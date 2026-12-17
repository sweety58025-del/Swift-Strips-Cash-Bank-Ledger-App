import { randomUUID } from "node:crypto";
import type { Express, RequestHandler } from "express";
import type pg from "pg";
import { z } from "zod";

type Role = "OWNER" | "CEO" | "ACCOUNTS";
type RequireRole = (...roles: Role[]) => RequestHandler;
type Audit = (
  userId: string | undefined,
  action: string,
  entity: string,
  entityId: string | undefined,
  beforeJson?: unknown,
  afterJson?: unknown,
  ip?: string,
  client?: pg.PoolClient,
) => Promise<void>;

const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((value) => {
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
});

class WorkflowConflictError extends Error {}

const matchSchema = z.object({
  bankEntryId: z.string().min(1),
  cashReceiptId: z.string().min(1).optional(),
  cashMovementId: z.string().min(1).optional(),
  amountPaise: z.number().int().positive().safe(),
  date: dateSchema.optional(),
  idempotencyKey: z.string().uuid(),
}).refine((value) => Boolean(value.cashReceiptId) !== Boolean(value.cashMovementId), {
  message: "Select exactly one cash receipt or cash payment",
});

const incomingBankEntrySchema = z.object({
  vendorId: z.string().min(1),
  bankAccountId: z.string().min(1).optional(),
  date: dateSchema,
  amountPaise: z.number().int().positive().safe(),
  utr: z.string().trim().min(6).max(128),
  purpose: z.string().trim().min(1).max(500),
  idempotencyKey: z.string().uuid(),
});

function todayInIndia() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((value) => value.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

function activeMatchSql(sourceColumn: "bankEntryId" | "cashReceiptId" | "cashMovementId") {
  return `
    SELECT COALESCE(SUM(match."amountPaise"),0) AS matched
    FROM "ExchangeMatch" match
    WHERE match."${sourceColumn}"=$1
      AND match."reversesId" IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM "ExchangeMatch" reversal WHERE reversal."reversesId"=match."id"
      )
  `;
}

export function registerLedgerWorkflowRoutes(
  app: Express,
  pool: pg.Pool,
  requireRole: RequireRole,
  audit: Audit,
) {
  app.post("/bank-entries", requireRole("OWNER", "ACCOUNTS"), async (req, res) => {
    const parsed = incomingBankEntrySchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json(parsed.error.flatten());
    const input = parsed.data;
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `SELECT pg_advisory_xact_lock(hashtext($1))`,
        [`idempotency:BankEntry:${input.idempotencyKey}`],
      );
      const previous = await client.query(`
        SELECT "id","vendorId","bankAccountId","date","amountPaise","utr","purpose","direction"
        FROM "BankEntry" WHERE "idempotencyKey"=$1
      `, [input.idempotencyKey]);
      if (previous.rowCount) {
        const row = previous.rows[0];
        const sameContent = row.direction === "IN"
          && row.vendorId === input.vendorId
          && row.bankAccountId === (input.bankAccountId ?? null)
          && (row.date instanceof Date ? row.date.toISOString().slice(0, 10) : String(row.date).slice(0, 10)) === input.date
          && BigInt(row.amountPaise) === BigInt(input.amountPaise)
          && row.utr === input.utr
          && row.purpose === input.purpose;
        if (!sameContent) throw new WorkflowConflictError("Idempotency key was already used for a different bank entry");
        await client.query("COMMIT");
        return res.status(200).json({ id: row.id, idempotent: true });
      }

      await client.query(
        `SELECT pg_advisory_xact_lock(hashtext($1))`,
        [`bank-entry-utr:${input.utr.toUpperCase().replace(/\s+/g, "")}`],
      );
      await client.query(
        `SELECT pg_advisory_xact_lock(hashtext($1))`,
        [`day-close:${input.date}`],
      );
      const closed = await client.query(
        `SELECT 1 FROM "DayClose" WHERE "date"=$1::date AND "status"='APPROVED' LIMIT 1`,
        [input.date],
      );
      if (closed.rowCount) throw new WorkflowConflictError("Cannot post a bank entry on an approved closed day");
      const vendor = await client.query(
        `SELECT "status" FROM "Vendor" WHERE "id"=$1 FOR SHARE`,
        [input.vendorId],
      );
      if (!vendor.rowCount) throw new WorkflowConflictError("Vendor not found");
      if (["NEEDS_REVIEW", "DISPUTED", "BLOCKED"].includes(vendor.rows[0].status)) {
        throw new WorkflowConflictError("Vendor must be cleared before posting bank entries");
      }
      if (input.bankAccountId) {
        const account = await client.query(
          `SELECT 1 FROM "BankAccount" WHERE "id"=$1 AND "active"=true FOR SHARE`,
          [input.bankAccountId],
        );
        if (!account.rowCount) throw new WorkflowConflictError("Company bank account not found or inactive");
      }

      const id = `incoming-bank-${randomUUID()}`;
      await client.query(`
        INSERT INTO "BankEntry" (
          "id","bankAccountId","vendorId","direction","date","amountPaise","utr","purpose",
          "state","createdById","idempotencyKey","createdAt"
        ) VALUES ($1,$2,$3,'IN',$4::date,$5,$6,$7,'POSTED',$8,$9,CURRENT_TIMESTAMP)
      `, [
        id, input.bankAccountId ?? null, input.vendorId, input.date,
        input.amountPaise.toString(), input.utr, input.purpose,
        req.user?.id ?? null, input.idempotencyKey,
      ]);
      await audit(req.user?.id, "CREATE_INCOMING_BANK_ENTRY", "BankEntry", id, null, {
        ...input,
        amountPaise: input.amountPaise.toString(),
        direction: "IN",
      }, req.ip, client);
      await client.query("COMMIT");
      return res.status(201).json({ id, direction: "IN", amountPaise: input.amountPaise.toString() });
    } catch (error) {
      await client.query("ROLLBACK");
      const code = (error as { code?: string }).code;
      if (error instanceof WorkflowConflictError || code === "23505" || code === "23503" || code === "P0001") {
        return res.status(409).json({
          error: error instanceof Error ? error.message : "Bank entry conflicts with an existing ledger record",
        });
      }
      console.error("Unable to create incoming bank entry", error);
      return res.status(500).json({ error: "Unable to create incoming bank entry" });
    } finally {
      client.release();
    }
  });

  app.get("/exchange-matches", requireRole("OWNER", "CEO", "ACCOUNTS"), async (_req, res) => {
    const bankEntries = await pool.query(`
      SELECT entry."id",entry."vendorId",vendor."displayName" AS "vendorName",
        entry."direction",entry."date"::text,entry."amountPaise"::text,
        entry."utr",entry."purpose",
        COALESCE(matches."matchedPaise",0)::text AS "matchedPaise",
        (entry."amountPaise"-COALESCE(matches."matchedPaise",0))::text AS "pendingPaise",
        (CURRENT_DATE-entry."date")::int AS "ageDays"
      FROM "BankEntry" entry
      JOIN "Vendor" vendor ON vendor."id"=entry."vendorId"
      LEFT JOIN LATERAL (
        SELECT SUM(match."amountPaise") AS "matchedPaise"
        FROM "ExchangeMatch" match
        WHERE match."bankEntryId"=entry."id" AND match."reversesId" IS NULL
          AND NOT EXISTS (SELECT 1 FROM "ExchangeMatch" reversal WHERE reversal."reversesId"=match."id")
      ) matches ON true
      WHERE entry."state"='POSTED' AND entry."reversesId" IS NULL
        AND entry."amountPaise">COALESCE(matches."matchedPaise",0)
      ORDER BY entry."date",entry."createdAt",entry."id"
    `);
    const cashEntries = await pool.query(`
      SELECT cash."id",cash."vendorId",vendor."displayName" AS "vendorName",
        'OUT' AS "bankDirection",'CASH_RECEIPT' AS "cashType",
        cash."date"::text,cash."amountPaise"::text,
        COALESCE(matches."matchedPaise",0)::text AS "matchedPaise",
        (cash."amountPaise"-COALESCE(matches."matchedPaise",0))::text AS "pendingPaise",
        (CURRENT_DATE-cash."date"::date)::int AS "ageDays"
      FROM "CashReceipt" cash
      JOIN "Vendor" vendor ON vendor."id"=cash."vendorId"
      LEFT JOIN LATERAL (
        SELECT SUM(match."amountPaise") AS "matchedPaise"
        FROM "ExchangeMatch" match
        WHERE match."cashReceiptId"=cash."id" AND match."reversesId" IS NULL
          AND NOT EXISTS (SELECT 1 FROM "ExchangeMatch" reversal WHERE reversal."reversesId"=match."id")
      ) matches ON true
      WHERE cash."state"<>'REVERSED' AND cash."isReversal"=false
        AND cash."amountPaise">COALESCE(matches."matchedPaise",0)
      UNION ALL
      SELECT movement."id",movement."vendorId",vendor."displayName" AS "vendorName",
        'IN' AS "bankDirection",'CASH_PAYMENT' AS "cashType",
        movement."effectiveDate"::text,movement."amountPaise"::text,
        COALESCE(matches."matchedPaise",0)::text AS "matchedPaise",
        (movement."amountPaise"-COALESCE(matches."matchedPaise",0))::text AS "pendingPaise",
        (CURRENT_DATE-movement."effectiveDate")::int AS "ageDays"
      FROM "CashMovement" movement
      JOIN "Vendor" vendor ON vendor."id"=movement."vendorId"
      LEFT JOIN LATERAL (
        SELECT SUM(match."amountPaise") AS "matchedPaise"
        FROM "ExchangeMatch" match
        WHERE match."cashMovementId"=movement."id" AND match."reversesId" IS NULL
          AND NOT EXISTS (SELECT 1 FROM "ExchangeMatch" reversal WHERE reversal."reversesId"=match."id")
      ) matches ON true
      WHERE movement."type"='PAYMENT' AND movement."amountPaise">COALESCE(matches."matchedPaise",0)
      ORDER BY 6,1
    `);
    res.json({
      bankEntries: bankEntries.rows,
      cashEntries: cashEntries.rows,
    });
  });

  app.get("/exchanges/:id/matches", requireRole("OWNER", "CEO", "ACCOUNTS"), async (req, res) => {
    const exchange = await pool.query(`
      SELECT "id","vendorId","transferIds","receiptIds"
      FROM "Exchange" WHERE "id"=$1
    `, [req.params.id]);
    if (!exchange.rowCount) return res.status(404).json({ error: "Exchange not found" });
    const { transferIds, receiptIds } = exchange.rows[0];
    const entries = await pool.query(`
      SELECT match."id",match."bankEntryId",match."cashReceiptId",match."cashMovementId",
        match."amountPaise"::text,match."date"::text,match."createdAt",
        bank."utr",bank."direction",cash."receivedBy"
      FROM "ExchangeMatch" match
      JOIN "BankEntry" bank ON bank."id"=match."bankEntryId"
      LEFT JOIN "CashReceipt" cash ON cash."id"=match."cashReceiptId"
      WHERE bank."legacyBankTransferId"=ANY($1::text[])
        AND (match."cashReceiptId"=ANY($2::text[]) OR match."cashMovementId" IS NOT NULL)
      ORDER BY match."date",match."createdAt",match."id"
    `, [transferIds, receiptIds]);
    res.json({ exchangeId: req.params.id, items: entries.rows });
  });

  app.post("/exchange-matches", requireRole("OWNER", "ACCOUNTS"), async (req, res) => {
    const parsed = matchSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json(parsed.error.flatten());
    const input = parsed.data;
    const date = input.date ?? todayInIndia();
    const cashKey = input.cashReceiptId
      ? `receipt:${input.cashReceiptId}`
      : `movement:${input.cashMovementId}`;
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`idempotency:ExchangeMatch:${input.idempotencyKey}`]);
      const previous = await client.query(`
        SELECT "id","bankEntryId","cashReceiptId","cashMovementId","amountPaise","date"
        FROM "ExchangeMatch" WHERE "idempotencyKey"=$1
      `, [input.idempotencyKey]);
      if (previous.rowCount) {
        const row = previous.rows[0];
        const sameContent = row.bankEntryId === input.bankEntryId
          && row.cashReceiptId === (input.cashReceiptId ?? null)
          && row.cashMovementId === (input.cashMovementId ?? null)
          && BigInt(row.amountPaise) === BigInt(input.amountPaise)
          && (row.date instanceof Date ? row.date.toISOString().slice(0, 10) : String(row.date).slice(0, 10)) === date;
        if (!sameContent) throw new WorkflowConflictError("Idempotency key was already used for a different match");
        await client.query("COMMIT");
        return res.status(200).json({ id: row.id, idempotent: true });
      }

      for (const lockKey of [`match:bank:${input.bankEntryId}`, `match:${cashKey}`].sort()) {
        await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [lockKey]);
      }
      await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`day-close:${date}`]);
      const closed = await client.query(
        `SELECT 1 FROM "DayClose" WHERE "date"=$1::date AND "status"='APPROVED' LIMIT 1`,
        [date],
      );
      if (closed.rowCount) throw new WorkflowConflictError("Cannot match a money entry on an approved closed day");
      const bank = await client.query(`
        SELECT "id","vendorId","direction","amountPaise","state","reversesId"
        FROM "BankEntry" WHERE "id"=$1 FOR UPDATE
      `, [input.bankEntryId]);
      if (!bank.rowCount || bank.rows[0].state !== "POSTED" || bank.rows[0].reversesId) {
        throw new WorkflowConflictError("Posted unreversed bank entry not found");
      }
      const bankEntry = bank.rows[0];
      let cashVendorId: string | null;
      let cashAmount: bigint;
      if (input.cashReceiptId) {
        const cash = await client.query(`
          SELECT "id","vendorId","amountPaise","state","isReversal"
          FROM "CashReceipt" WHERE "id"=$1 FOR UPDATE
        `, [input.cashReceiptId]);
        if (!cash.rowCount || cash.rows[0].isReversal || cash.rows[0].state === "REVERSED") {
          throw new WorkflowConflictError("Posted cash receipt not found");
        }
        if (bankEntry.direction !== "OUT") throw new WorkflowConflictError("Outgoing bank entries can only match cash receipts");
        cashVendorId = cash.rows[0].vendorId;
        cashAmount = BigInt(cash.rows[0].amountPaise);
      } else {
        const cash = await client.query(`
          SELECT "id","vendorId","amountPaise","type"
          FROM "CashMovement" WHERE "id"=$1 FOR UPDATE
        `, [input.cashMovementId]);
        if (!cash.rowCount || cash.rows[0].type !== "PAYMENT") throw new WorkflowConflictError("Cash payment not found");
        if (bankEntry.direction !== "IN") throw new WorkflowConflictError("Incoming bank entries can only match cash payments");
        cashVendorId = cash.rows[0].vendorId;
        cashAmount = BigInt(cash.rows[0].amountPaise);
      }
      if (!bankEntry.vendorId || bankEntry.vendorId !== cashVendorId) {
        throw new WorkflowConflictError("Bank and cash entries must belong to the same vendor");
      }
      const bankMatched = await client.query(activeMatchSql("bankEntryId"), [input.bankEntryId]);
      const cashColumn = input.cashReceiptId ? "cashReceiptId" : "cashMovementId";
      const cashMatched = await client.query(activeMatchSql(cashColumn), [input.cashReceiptId ?? input.cashMovementId]);
      const amount = BigInt(input.amountPaise);
      if (amount > BigInt(bankEntry.amountPaise) - BigInt(bankMatched.rows[0].matched)
        || amount > cashAmount - BigInt(cashMatched.rows[0].matched)) {
        throw new WorkflowConflictError("Match amount exceeds the pending amount on one of its entries");
      }
      const id = `exchange-match-${randomUUID()}`;
      await client.query(`
        INSERT INTO "ExchangeMatch" (
          "id","bankEntryId","cashReceiptId","cashMovementId","date","amountPaise",
          "userId","idempotencyKey","createdAt"
        ) VALUES ($1,$2,$3,$4,$5::date,$6,$7,$8,CURRENT_TIMESTAMP)
      `, [
        id, input.bankEntryId, input.cashReceiptId ?? null, input.cashMovementId ?? null,
        date, amount.toString(), req.user?.id ?? null, input.idempotencyKey,
      ]);
      await audit(req.user?.id, "CREATE_EXCHANGE_MATCH", "ExchangeMatch", id, null, {
        bankEntryId: input.bankEntryId,
        cashReceiptId: input.cashReceiptId ?? null,
        cashMovementId: input.cashMovementId ?? null,
        amountPaise: amount.toString(),
      }, req.ip, client);
      await client.query("COMMIT");
      return res.status(201).json({ id, amountPaise: amount.toString() });
    } catch (error) {
      await client.query("ROLLBACK");
      const code = (error as { code?: string }).code;
      if (error instanceof WorkflowConflictError || code === "23505" || code === "23503" || code === "P0001") {
        return res.status(409).json({ error: error instanceof Error ? error.message : "Match conflicts with an existing ledger record" });
      }
      if (error instanceof z.ZodError) return res.status(400).json({ error: error.message });
      console.error("Unable to create exchange match", error);
      return res.status(500).json({ error: "Unable to create exchange match" });
    } finally {
      client.release();
    }
  });
}
