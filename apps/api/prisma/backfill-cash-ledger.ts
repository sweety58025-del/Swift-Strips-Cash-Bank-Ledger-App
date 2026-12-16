import "dotenv/config";
import pg from "pg";

const { Pool } = pg;

type LegacyRow = Record<string, any>;
type SideAllocation = { lotId: string; amountPaise: bigint };
type MoneyEvent = {
  date: string;
  createdAt: Date;
  id: string;
  priority: number;
  apply: () => Promise<void>;
};

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const accountByLegacyId = new Map<string, string>();
const lotsByAccount = new Map<string, Map<string, bigint>>();
const lotMetadata = new Map<string, { sourceDate: string; sequence: number; sourceType: string; vendorId: string | null }>();
const receiptLotById = new Map<string, string>();
const movementOutLots = new Map<string, SideAllocation[]>();
const movementBySource = new Map<string, string>();
const backfilledMovementIds = new Set<string>();
let lotSequence = 0;

function money(value: unknown): bigint {
  return BigInt(String(value));
}

function keyFor(sourceType: string, sourceId: string): string {
  return `${sourceType}:${sourceId}`;
}

function movementId(sourceType: string, sourceId: string): string {
  return `backfill:${sourceType}:${sourceId}`;
}

function ensurePositive(amount: bigint, description: string): void {
  if (amount <= 0n) throw new Error(`${description} must be positive`);
}

function balanceFor(accountId: string, lotId: string): bigint {
  return lotsByAccount.get(accountId)?.get(lotId) ?? 0n;
}

function changeBalance(accountId: string, lotId: string, delta: bigint): void {
  const accountLots = lotsByAccount.get(accountId) ?? new Map<string, bigint>();
  const next = (accountLots.get(lotId) ?? 0n) + delta;
  if (next < 0n) throw new Error(`Backfill would make lot ${lotId} negative in account ${accountId}`);
  accountLots.set(lotId, next);
  lotsByAccount.set(accountId, accountLots);
}

function allocateOldest(accountId: string, amount: bigint, date: string): SideAllocation[] {
  let remaining = amount;
  const candidates = Array.from(lotMetadata.entries())
    .filter(([lotId, lot]) => lot.sourceDate <= date && balanceFor(accountId, lotId) > 0n)
    .sort(([, left], [, right]) =>
      left.sourceDate.localeCompare(right.sourceDate)
      || left.sequence - right.sequence,
    );
  const allocations: SideAllocation[] = [];
  for (const [lotId] of candidates) {
    const available = balanceFor(accountId, lotId);
    const used = available < remaining ? available : remaining;
    if (used > 0n) {
      allocations.push({ lotId, amountPaise: used });
      changeBalance(accountId, lotId, -used);
      remaining -= used;
    }
    if (remaining === 0n) break;
  }
  if (remaining > 0n) {
    throw new Error(`Insufficient attributed cash in ${accountId} on ${date}; short by ${remaining} paise`);
  }
  return allocations;
}

async function insertLot(
  client: pg.PoolClient,
  row: {
    id: string;
    sourceType: "RECEIPT" | "OPENING" | "UNATTRIBUTED";
    sourceId: string;
    sourceDate: string;
    amountPaise: bigint;
    attributionState: "ATTRIBUTED" | "UNATTRIBUTED";
    vendorId?: string | null;
    createdById?: string | null;
  },
): Promise<void> {
  ensurePositive(row.amountPaise, `Cash lot ${row.id}`);
  await client.query(`
    INSERT INTO "CashLot" (
      "id","sourceType","sourceId","sourceDate","originalAmountPaise","attributionState",
      "vendorId","createdById","createdAt"
    ) VALUES ($1,$2,$3,$4::date,$5,$6,$7,$8,CURRENT_TIMESTAMP)
    ON CONFLICT ("sourceType","sourceId") DO NOTHING
  `, [
    row.id, row.sourceType, row.sourceId, row.sourceDate, row.amountPaise.toString(),
    row.attributionState, row.vendorId ?? null, row.createdById ?? null,
  ]);
  lotMetadata.set(row.id, {
    sourceDate: row.sourceDate,
    sequence: lotSequence++,
    sourceType: row.sourceType,
    vendorId: row.vendorId ?? null,
  });
}

async function insertMovement(
  client: pg.PoolClient,
  movement: {
    id: string;
    type: string;
    date: string;
    fromAccountId?: string | null;
    toAccountId?: string | null;
    partyId?: string | null;
    vendorId?: string | null;
    sourceType?: string | null;
    sourceId?: string | null;
    amountPaise: bigint;
    purpose?: string | null;
    counterpartySnapshot?: string | null;
    proofUrl?: string | null;
    userId?: string | null;
    reversesId?: string | null;
    out?: SideAllocation[];
    in?: SideAllocation[];
    eventState?: string;
    eventReason?: string | null;
  },
): Promise<void> {
  ensurePositive(movement.amountPaise, `Cash movement ${movement.id}`);
  const out = movement.out ?? [];
  const incoming = movement.in ?? [];
  const outTotal = out.reduce((sum, item) => sum + item.amountPaise, 0n);
  const inTotal = incoming.reduce((sum, item) => sum + item.amountPaise, 0n);
  if (movement.fromAccountId && outTotal !== movement.amountPaise) {
    throw new Error(`Cash movement ${movement.id} has an incomplete source allocation`);
  }
  if (movement.toAccountId && movement.eventState !== "IN_TRANSIT" && inTotal !== movement.amountPaise) {
    throw new Error(`Cash movement ${movement.id} has an incomplete destination allocation`);
  }
  if (outTotal > 0n && outTotal !== movement.amountPaise) {
    throw new Error(`Cash movement ${movement.id} source lots do not equal its amount`);
  }
  if (inTotal > 0n && inTotal !== movement.amountPaise) {
    throw new Error(`Cash movement ${movement.id} destination lots do not equal its amount`);
  }

  await client.query(`
    INSERT INTO "CashMovement" (
      "id","type","effectiveDate","fromAccountId","toAccountId","partyId","vendorId",
      "sourceType","sourceId","amountPaise","purpose","counterpartySnapshot","proofUrl",
      "userId","idempotencyKey","reversesId","createdAt"
    ) VALUES ($1,$2,$3::date,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,CURRENT_TIMESTAMP)
    ON CONFLICT ("id") DO NOTHING
  `, [
    movement.id, movement.type, movement.date, movement.fromAccountId ?? null,
    movement.toAccountId ?? null, movement.partyId ?? null, movement.vendorId ?? null,
    movement.sourceType ?? null, movement.sourceId ?? null, movement.amountPaise.toString(),
    movement.purpose ?? null, movement.counterpartySnapshot ?? null, movement.proofUrl ?? null,
    movement.userId ?? null, `legacy-backfill:${movement.id}`, movement.reversesId ?? null,
  ]);

  for (const allocation of out) {
    if (movement.fromAccountId) {
      await client.query(`
        INSERT INTO "MovementLot" ("movementId","lotId","accountId","side","amountPaise")
        VALUES ($1,$2,$3,'OUT',$4)
        ON CONFLICT ("movementId","lotId","accountId","side") DO NOTHING
      `, [movement.id, allocation.lotId, movement.fromAccountId, allocation.amountPaise.toString()]);
    }
  }
  for (const allocation of incoming) {
    if (movement.toAccountId) {
      await client.query(`
        INSERT INTO "MovementLot" ("movementId","lotId","accountId","side","amountPaise")
        VALUES ($1,$2,$3,'IN',$4)
        ON CONFLICT ("movementId","lotId","accountId","side") DO NOTHING
      `, [movement.id, allocation.lotId, movement.toAccountId, allocation.amountPaise.toString()]);
    }
  }
  if (movement.eventState) {
    await client.query(`
      INSERT INTO "CashMovementEvent" ("id","movementId","state","reason","createdAt")
      VALUES ($1,$2,$3,$4,CURRENT_TIMESTAMP)
      ON CONFLICT ("id") DO NOTHING
    `, [`${movement.id}:event`, movement.id, movement.eventState, movement.eventReason ?? null]);
  }
  if (movement.sourceType && movement.sourceId) {
    movementBySource.set(keyFor(movement.sourceType, movement.sourceId), movement.id);
  }
  movementOutLots.set(movement.id, out.map((item) => ({ ...item })));
  backfilledMovementIds.add(movement.id);
}

async function addInboundLot(
  client: pg.PoolClient,
  options: {
    entryId: string;
    accountId: string;
    amountPaise: bigint;
    date: string;
    createdById?: string | null;
    vendorId?: string | null;
    purpose?: string | null;
    counterparty?: string | null;
    sourceType?: string;
    sourceId?: string;
    reversesId?: string | null;
    allocations?: SideAllocation[];
  },
): Promise<void> {
  const lotId = `backfill:unattributed:${options.entryId}`;
  let allocations = options.allocations;
  if (!allocations?.length) {
    await insertLot(client, {
      id: lotId,
      sourceType: "UNATTRIBUTED",
      sourceId: options.entryId,
      sourceDate: options.date,
      amountPaise: options.amountPaise,
      attributionState: "UNATTRIBUTED",
      createdById: options.createdById,
      vendorId: options.vendorId,
    });
    allocations = [{ lotId, amountPaise: options.amountPaise }];
  }
  for (const allocation of allocations) changeBalance(options.accountId, allocation.lotId, allocation.amountPaise);
  await insertMovement(client, {
    id: `backfill:entry:${options.entryId}`,
    type: options.reversesId ? "REVERSAL" : "RETURN",
    date: options.date,
    toAccountId: options.accountId,
    amountPaise: options.amountPaise,
    sourceType: options.sourceType ?? "CUSTODY_ENTRY",
    sourceId: options.sourceId ?? options.entryId,
    purpose: options.purpose,
    counterpartySnapshot: options.counterparty,
    userId: options.createdById,
    reversesId: options.reversesId,
    in: allocations,
  });
}

async function main(): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('swift-ledger-phase4-backfill'))`);

    const accountRows = (await client.query(`SELECT "id","legacyCustodyId","kind" FROM "CashLedgerAccount"`)).rows as LegacyRow[];
    for (const row of accountRows) {
      if (row.legacyCustodyId) accountByLegacyId.set(row.legacyCustodyId, row.id);
    }
    const poolRows = accountRows.filter((row) => row.kind === "POOL");
    if (poolRows.length !== 1) throw new Error(`Expected exactly one shadow Cash Pool account; found ${poolRows.length}`);
    const poolAccountId = poolRows[0].id as string;
    if (!accountRows.some((row) => row.legacyCustodyId)) throw new Error("No mapped custody accounts exist");

    const existing = await client.query(`
      SELECT COUNT(*) AS count FROM "CashMovement"
      WHERE "id" NOT LIKE 'backfill:%'
    `);
    if (money(existing.rows[0].count) > 0n) {
      throw new Error("Shadow ledger already contains non-backfill movements; refusing to mix phase-4 data");
    }

    const custodyRows = (await client.query(`SELECT "id","name" FROM "CustodyAccount"`)).rows as LegacyRow[];
    const accountNames = new Map<string, string>();
    for (const row of custodyRows) {
      const accountId = accountByLegacyId.get(row.id);
      if (!accountId) throw new Error(`Custody account ${row.id} has no shadow account mapping`);
      accountNames.set(row.id, accountId);
      lotsByAccount.set(accountId, new Map());
    }

    const receipts = (await client.query(
      `SELECT *, "date"::date::text AS "effectiveDate" FROM "CashReceipt" ORDER BY "date","createdAt","id"`,
    )).rows as LegacyRow[];
    const openings = (await client.query(
      `SELECT *, "asOfDate"::date::text AS "effectiveDate" FROM "OpeningBalance" WHERE "custodyId" IS NOT NULL ORDER BY "asOfDate","createdAt","id"`,
    )).rows as LegacyRow[];
    const distributions = (await client.query(
      `SELECT *, "date"::date::text AS "effectiveDate" FROM "CashDistribution" ORDER BY "date","createdAt","id"`,
    )).rows as LegacyRow[];
    const entries = (await client.query(
      `SELECT *, "date"::date::text AS "effectiveDate" FROM "CustodyEntry" ORDER BY "date","createdAt","id"`,
    )).rows as LegacyRow[];
    const bankTransfers = (await client.query(
      `SELECT *, "date"::date::text AS "effectiveDate" FROM "BankTransfer" ORDER BY "date","createdAt","id"`,
    )).rows as LegacyRow[];
    const vendorEntries = (await client.query(`SELECT * FROM "VendorLedgerEntry"`)).rows as LegacyRow[];
    const vendorEntryById = new Map(vendorEntries.map((row) => [row.id as string, row]));
    const receiptById = new Map(receipts.map((row) => [row.id as string, row]));
    const openingById = new Map(openings.map((row) => [row.id as string, row]));
    const reversalById = new Map(
      ((await client.query(`SELECT "id","entityType","entityId" FROM "Reversal"`)).rows as LegacyRow[])
        .map((row) => [row.id as string, row]),
    );
    const distributionReversals = (await client.query(`
      SELECT reversal.*, distribution."receiptId",distribution."custodyId",
             reversal."date"::date::text AS "effectiveDate"
      FROM "CashDistributionReversal" reversal
      JOIN "CashDistribution" distribution ON distribution."id"=reversal."distributionId"
      ORDER BY reversal."date","createdAt","id"
    `)).rows as LegacyRow[];

    const events: MoneyEvent[] = [];
    for (const receipt of receipts) {
      if (receipt.isReversal || receipt.state === "DRAFT" || receipt.state === "REVERSED") continue;
      const amountPaise = money(receipt.amountPaise);
      ensurePositive(amountPaise, `Cash receipt ${receipt.id}`);
      const sourceDate = receipt.effectiveDate as string;
      const lotId = `backfill:receipt:${receipt.id}`;
      const movement = movementId("receipt", receipt.id);
      receiptLotById.set(receipt.id, lotId);
      events.push({
        date: sourceDate,
        createdAt: new Date(receipt.createdAt),
        id: receipt.id,
        priority: 1,
        apply: async () => {
          await insertLot(client, {
            id: lotId,
            sourceType: "RECEIPT",
            sourceId: receipt.id,
            sourceDate,
            amountPaise,
            attributionState: "ATTRIBUTED",
            vendorId: receipt.vendorId,
            createdById: receipt.userId,
          });
          changeBalance(poolAccountId, lotId, amountPaise);
          await insertMovement(client, {
            id: movement,
            type: "RECEIPT",
            date: sourceDate,
            toAccountId: poolAccountId,
            vendorId: receipt.vendorId,
            sourceType: "CASH_RECEIPT",
            sourceId: receipt.id,
            amountPaise,
            purpose: receipt.purpose,
            proofUrl: receipt.proofUrl,
            userId: receipt.userId,
            in: [{ lotId, amountPaise }],
          });
        },
      });
    }

    for (const opening of openings) {
      if (opening.direction === "TO_PAY" && money(opening.amountPaise) > 0n) {
        const reviewState = opening.state === "REVERSED" ? "HISTORICAL" : "UNRESOLVED";
        await client.query(`
          INSERT INTO "CashOpeningReview" (
            "id","openingBalanceId","custodyAccountId","direction","amountPaise","openingState",
            "reviewState","createdAt"
          ) VALUES ($1,$2,$3,'TO_PAY',$4,$5,$6,CURRENT_TIMESTAMP)
          ON CONFLICT ("openingBalanceId") DO NOTHING
        `, [`backfill:opening-review:${opening.id}`, opening.id, opening.custodyId, opening.amountPaise.toString(), opening.state, reviewState]);
        continue;
      }
      if (opening.direction !== "TO_TAKE" || opening.state === "PENDING_APPROVAL") continue;
      const accountId = accountNames.get(opening.custodyId);
      if (!accountId) throw new Error(`Opening ${opening.id} refers to an unmapped custody account`);
      const amountPaise = money(opening.amountPaise);
      ensurePositive(amountPaise, `Cash opening ${opening.id}`);
      const lotId = `backfill:opening:${opening.id}`;
      const sourceDate = opening.effectiveDate as string;
      events.push({
        date: sourceDate,
        createdAt: new Date(opening.createdAt),
        id: opening.id,
        priority: 0,
        apply: async () => {
          await insertLot(client, {
            id: lotId,
            sourceType: "OPENING",
            sourceId: opening.id,
            sourceDate,
            amountPaise,
            attributionState: "ATTRIBUTED",
            createdById: opening.createdById,
          });
          changeBalance(accountId, lotId, amountPaise);
          await insertMovement(client, {
            id: movementId("opening", opening.id),
            type: "OPENING",
            date: sourceDate,
            toAccountId: accountId,
            sourceType: "OPENING_BALANCE",
            sourceId: opening.id,
            amountPaise,
            purpose: opening.note,
            userId: opening.createdById,
            in: [{ lotId, amountPaise }],
          });
        },
      });
    }

    for (const distribution of distributions) {
      const lotId = receiptLotById.get(distribution.receiptId);
      const accountId = accountNames.get(distribution.custodyId);
      if (!lotId || !accountId) {
        if (distribution.acknowledged || distribution.state === "PENDING_ACKNOWLEDGEMENT") {
          throw new Error(`Distribution ${distribution.id} has no eligible receipt lot or mapped account`);
        }
        continue;
      }
      const receipt = receiptById.get(distribution.receiptId);
      if (!receipt) throw new Error(`Distribution ${distribution.id} has no receipt`);
      const amountPaise = money(distribution.amountPaise);
      ensurePositive(amountPaise, `Cash distribution ${distribution.id}`);
      const isReversed = distributionReversals.some((row) => row.distributionId === distribution.id);
      const date = distribution.effectiveDate as string;
      events.push({
        date,
        createdAt: new Date(distribution.createdAt),
        id: distribution.id,
        priority: 2,
        apply: async () => {
          if (isReversed && !distribution.acknowledged) {
            throw new Error(`Pending distribution ${distribution.id} cannot have an approved reversal`);
          }
          const available = balanceFor(poolAccountId, lotId);
          if (available < amountPaise) {
            throw new Error(`Distribution ${distribution.id} exceeds its receipt lot by ${amountPaise - available} paise`);
          }
          changeBalance(poolAccountId, lotId, -amountPaise);
          if (distribution.acknowledged) changeBalance(accountId, lotId, amountPaise);
          await insertMovement(client, {
            id: movementId("distribution", distribution.id),
            type: "ALLOCATE",
            date,
            fromAccountId: poolAccountId,
            toAccountId: accountId,
            sourceType: "CASH_DISTRIBUTION",
            sourceId: distribution.id,
            vendorId: receipt.vendorId,
            amountPaise,
            purpose: `Cash allocation to ${distribution.handedTo}`,
            counterpartySnapshot: distribution.handedTo,
            out: [{ lotId, amountPaise }],
            in: distribution.acknowledged ? [{ lotId, amountPaise }] : [],
            eventState: distribution.acknowledged ? "ACKNOWLEDGED" : "IN_TRANSIT",
          });
        },
      });
    }

    for (const receipt of receipts) {
      if (!receipt.isReversal || receipt.state === "DRAFT" || receipt.state === "REVERSED") continue;
      const originalLotId = receiptLotById.get(receipt.reversesId);
      const originalMovementId = movementId("receipt", receipt.reversesId);
      if (!originalLotId) throw new Error(`Receipt reversal ${receipt.id} has no eligible original receipt`);
      const accountId = poolAccountId;
      const amountPaise = money(receipt.amountPaise);
      const date = receipt.effectiveDate as string;
      events.push({
        date,
        createdAt: new Date(receipt.createdAt),
        id: receipt.id,
        priority: 3,
        apply: async () => {
          if (balanceFor(accountId, originalLotId) < amountPaise) {
            throw new Error(`Receipt reversal ${receipt.id} cannot consume its remaining source lot`);
          }
          changeBalance(accountId, originalLotId, -amountPaise);
          await insertMovement(client, {
            id: movementId("receipt-reversal", receipt.id),
            type: "REVERSAL",
            date,
            fromAccountId: accountId,
            sourceType: "CASH_RECEIPT_REVERSAL",
            sourceId: receipt.id,
            amountPaise,
            vendorId: receipt.vendorId,
            purpose: receipt.purpose,
            userId: receipt.userId,
            reversesId: originalMovementId,
            out: [{ lotId: originalLotId, amountPaise }],
          });
        },
      });
    }

    for (const reversal of distributionReversals) {
      const lotId = receiptLotById.get(reversal.receiptId);
      const accountId = accountNames.get(reversal.custodyId);
      if (!lotId || !accountId) throw new Error(`Distribution reversal ${reversal.id} has no source lot/account`);
      const originalDistributionId = reversal.distributionId as string;
      const date = reversal.effectiveDate as string;
      const amountPaise = money(reversal.amountPaise);
      events.push({
        date,
        createdAt: new Date(reversal.createdAt),
        id: reversal.id,
        priority: 4,
        apply: async () => {
          if (balanceFor(accountId, lotId) < amountPaise) {
            throw new Error(`Distribution reversal ${reversal.id} exceeds its current lot balance`);
          }
          changeBalance(accountId, lotId, -amountPaise);
          changeBalance(poolAccountId, lotId, amountPaise);
          await insertMovement(client, {
            id: movementId("distribution-reversal", reversal.id),
            type: "REVERSAL",
            date,
            fromAccountId: accountId,
            toAccountId: poolAccountId,
            sourceType: "CASH_DISTRIBUTION_REVERSAL",
            sourceId: reversal.id,
            vendorId: receiptById.get(reversal.receiptId)?.vendorId,
            amountPaise,
            reversesId: movementId("distribution", originalDistributionId),
            out: [{ lotId, amountPaise }],
            in: [{ lotId, amountPaise }],
            eventState: "REVERSAL_APPROVED",
          });
        },
      });
    }

    const transferGroups = new Map<string, LegacyRow[]>();
    const otherEntries: LegacyRow[] = [];
    const excludedReasons = new Set(["distribution", "opening", "opening-reversal"]);
    for (const entry of entries) {
      const reason = String(entry.reason).toLowerCase();
      const direction = String(entry.direction).toLowerCase();
      if (direction !== "in" && direction !== "out") {
        throw new Error(`Custody entry ${entry.id} has unsupported direction ${entry.direction}`);
      }
      if (excludedReasons.has(reason)) continue;
      if (reason === "custody-transfer") {
        if (!entry.linkedRecord) throw new Error(`Custody transfer entry ${entry.id} has no linked record`);
        const group = transferGroups.get(entry.linkedRecord) ?? [];
        group.push(entry);
        transferGroups.set(entry.linkedRecord, group);
      } else {
        otherEntries.push(entry);
      }
    }
    for (const [linkedRecord, group] of transferGroups) {
      const outs = group.filter((entry) => String(entry.direction).toLowerCase() === "out");
      const ins = group.filter((entry) => String(entry.direction).toLowerCase() === "in");
      if (group.length !== 2 || outs.length !== 1 || ins.length !== 1 || money(outs[0].amountPaise) !== money(ins[0].amountPaise)) {
        throw new Error(`Custody transfer ${linkedRecord} does not have one matching source and destination entry`);
      }
      const sourceAccountId = accountNames.get(outs[0].custodyId);
      const destinationAccountId = accountNames.get(ins[0].custodyId);
      if (!sourceAccountId || !destinationAccountId) throw new Error(`Custody transfer ${linkedRecord} has an unmapped account`);
      const date = outs[0].effectiveDate as string;
      const amountPaise = money(outs[0].amountPaise);
      events.push({
        date,
        createdAt: new Date(outs[0].createdAt),
        id: linkedRecord,
        priority: 5,
        apply: async () => {
          const allocations = allocateOldest(sourceAccountId, amountPaise, date);
          for (const allocation of allocations) changeBalance(destinationAccountId, allocation.lotId, allocation.amountPaise);
          await insertMovement(client, {
            id: movementId("custody-transfer", linkedRecord),
            type: "TRANSFER",
            date,
            fromAccountId: sourceAccountId,
            toAccountId: destinationAccountId,
            sourceType: "CUSTODY_MOVEMENT",
            sourceId: linkedRecord,
            amountPaise,
            purpose: outs[0].purpose,
            counterpartySnapshot: ins[0].counterparty,
            out: allocations,
            in: allocations,
            eventState: "ACKNOWLEDGED",
          });
        },
      });
    }

    const reversalGroups = new Map<string, LegacyRow[]>();
    const directEvents: LegacyRow[] = [];
    for (const entry of otherEntries) {
      if (String(entry.reason).toLowerCase() === "reversal" && entry.linkedRecord) {
        const group = reversalGroups.get(entry.linkedRecord) ?? [];
        group.push(entry);
        reversalGroups.set(entry.linkedRecord, group);
      } else directEvents.push(entry);
    }
    for (const [reversalId, group] of reversalGroups) {
      if (group.length !== 2) {
        directEvents.push(...group);
        continue;
      }
      const reversal = reversalById.get(reversalId);
      if (!reversal || reversal.entityType !== "CustodyMovement") {
        directEvents.push(...group);
        continue;
      }
      const originalId = reversal.entityId as string;
      const originalMovement = movementBySource.get(keyFor("CUSTODY_MOVEMENT", originalId));
      if (!originalMovement) {
        directEvents.push(...group);
        continue;
      }
      const outEntry = group.find((entry) => String(entry.direction).toLowerCase() === "out");
      const inEntry = group.find((entry) => String(entry.direction).toLowerCase() === "in");
      if (!outEntry || !inEntry) throw new Error(`Movement reversal ${reversalId} has invalid directions`);
      const sourceAccountId = accountNames.get(outEntry.custodyId);
      const destinationAccountId = accountNames.get(inEntry.custodyId);
      const amountPaise = money(outEntry.amountPaise);
      const allocations = movementOutLots.get(originalMovement) ?? [];
      const originalAmount = allocations.reduce((sum, item) => sum + item.amountPaise, 0n);
      if (!sourceAccountId || !destinationAccountId || originalAmount !== amountPaise) {
        throw new Error(`Movement reversal ${reversalId} does not match the original transfer`);
      }
      events.push({
        date: outEntry.effectiveDate as string,
        createdAt: new Date(outEntry.createdAt),
        id: reversalId,
        priority: 6,
        apply: async () => {
          for (const allocation of allocations) {
            if (balanceFor(sourceAccountId, allocation.lotId) < allocation.amountPaise) {
              throw new Error(`Movement reversal ${reversalId} cannot restore the original lots`);
            }
            changeBalance(sourceAccountId, allocation.lotId, -allocation.amountPaise);
            changeBalance(destinationAccountId, allocation.lotId, allocation.amountPaise);
          }
          await insertMovement(client, {
            id: movementId("custody-reversal", reversalId),
            type: "REVERSAL",
            date: outEntry.effectiveDate,
            fromAccountId: sourceAccountId,
            toAccountId: destinationAccountId,
            sourceType: "REVERSAL",
            sourceId: reversalId,
            amountPaise,
            reversesId: originalMovement,
            out: allocations,
            in: allocations,
            eventState: "REVERSAL_APPROVED",
          });
        },
      });
    }

    for (const entry of directEvents) {
      const direction = String(entry.direction).toLowerCase();
      if (direction !== "in" && direction !== "out") {
        throw new Error(`Custody entry ${entry.id} has unsupported direction ${entry.direction}`);
      }
      const accountId = accountNames.get(entry.custodyId);
      if (!accountId) throw new Error(`Custody entry ${entry.id} has no mapped account`);
      const amountPaise = money(entry.amountPaise);
      ensurePositive(amountPaise, `Custody entry ${entry.id}`);
      const vendorEntry = entry.linkedRecord ? vendorEntryById.get(entry.linkedRecord) : undefined;
      const date = entry.effectiveDate as string;
      const reversal = entry.linkedRecord ? reversalById.get(entry.linkedRecord) : undefined;
      if (direction === "in") {
        let restore: SideAllocation[] | undefined;
        let reversesId: string | null = null;
        let sourceType = "CUSTODY_ENTRY";
        let sourceId = entry.id as string;
        if (reversal?.entityType === "VendorLedgerEntry" || reversal?.entityType === "CustodyMovement") {
          const original = reversal.entityType === "VendorLedgerEntry"
            ? vendorEntryById.get(reversal.entityId as string)
            : undefined;
          const originalMovement = original
            ? movementBySource.get(keyFor("VENDOR_LEDGER_ENTRY", original.id))
            : movementBySource.get(keyFor("CUSTODY_MOVEMENT", reversal.entityId as string));
          if (originalMovement) {
            restore = movementOutLots.get(originalMovement);
            reversesId = originalMovement;
            sourceType = "REVERSAL";
            sourceId = reversal.id as string;
          }
        }
        events.push({
          date,
          createdAt: new Date(entry.createdAt),
          id: entry.id,
          priority: 7,
          apply: async () => {
            if (restore) {
              const total = restore.reduce((sum, item) => sum + item.amountPaise, 0n);
              if (total !== amountPaise) throw new Error(`Vendor payment reversal ${entry.id} amount differs from its original`);
              await addInboundLot(client, {
                entryId: entry.id,
                accountId,
                amountPaise,
                date,
                vendorId: vendorEntry?.vendorId,
                purpose: entry.purpose,
                counterparty: entry.counterparty,
                sourceType,
                sourceId,
                reversesId,
                allocations: restore,
              });
            } else {
              await addInboundLot(client, {
                entryId: entry.id,
                accountId,
                amountPaise,
                date,
                createdById: vendorEntry?.userId,
                vendorId: vendorEntry?.vendorId,
                purpose: entry.purpose,
                counterparty: entry.counterparty,
              });
            }
          },
        });
      } else {
        events.push({
          date,
          createdAt: new Date(entry.createdAt),
          id: entry.id,
          priority: 7,
          apply: async () => {
            const allocations = allocateOldest(accountId, amountPaise, date);
            const id = movementId("entry", entry.id);
            await insertMovement(client, {
              id,
              type: "PAYMENT",
              date,
              fromAccountId: accountId,
              vendorId: vendorEntry?.vendorId,
              sourceType: vendorEntry
                ? "VENDOR_LEDGER_ENTRY"
                : String(entry.reason).toLowerCase() === "cash-disbursement" && entry.linkedRecord
                  ? "CUSTODY_MOVEMENT"
                  : "CUSTODY_ENTRY",
              sourceId: vendorEntry?.id
                ?? (String(entry.reason).toLowerCase() === "cash-disbursement" ? entry.linkedRecord : entry.id),
              amountPaise,
              purpose: entry.purpose ?? entry.reason,
              counterpartySnapshot: entry.counterparty,
              userId: vendorEntry?.userId,
              out: allocations,
            });
            if (vendorEntry) movementBySource.set(keyFor("VENDOR_LEDGER_ENTRY", vendorEntry.id), id);
          },
        });
      }
    }

    for (const opening of openings) {
      if (opening.direction !== "TO_TAKE" || opening.state !== "REVERSED") continue;
      const entry = entries.find((candidate) =>
        candidate.reason === "opening-reversal" && candidate.linkedRecord === opening.id,
      );
      if (!entry) continue;
      const accountId = accountNames.get(opening.custodyId);
      const lotId = `backfill:opening:${opening.id}`;
      if (!accountId || !lotMetadata.has(lotId)) throw new Error(`Reversed opening ${opening.id} has no positive opening lot`);
      const amountPaise = money(entry.amountPaise);
      const date = entry.effectiveDate as string;
      events.push({
        date,
        createdAt: new Date(entry.createdAt),
        id: entry.id,
        priority: 8,
        apply: async () => {
          if (balanceFor(accountId, lotId) < amountPaise) {
            throw new Error(`Opening reversal ${entry.id} exceeds the original opening lot`);
          }
          changeBalance(accountId, lotId, -amountPaise);
          await insertMovement(client, {
            id: movementId("opening-reversal", entry.id),
            type: "REVERSAL",
            date,
            fromAccountId: accountId,
            sourceType: "OPENING_REVERSAL",
            sourceId: opening.id,
            amountPaise,
            reversesId: movementId("opening", opening.id),
            out: [{ lotId, amountPaise }],
          });
        },
      });
    }

    events.sort((left, right) =>
      left.date.localeCompare(right.date)
      || left.createdAt.getTime() - right.createdAt.getTime()
      || left.priority - right.priority
      || left.id.localeCompare(right.id),
    );
    for (const event of events) await event.apply();

    const bankTransferOrder = [
      ...bankTransfers.filter((transfer) => !transfer.isReversal),
      ...bankTransfers.filter((transfer) => transfer.isReversal),
    ];
    for (const transfer of bankTransferOrder) {
      const amountPaise = money(transfer.amountPaise);
      ensurePositive(amountPaise, `Bank transfer ${transfer.id}`);
      const utr = String(transfer.utr).replace(/\s+/g, "").toUpperCase();
      if (!utr) throw new Error(`Bank transfer ${transfer.id} has an empty normalized UTR`);
      const bankEntryId = `backfill:bank-transfer:${transfer.id}`;
      const isReversal = Boolean(transfer.isReversal);
      await client.query(`
        INSERT INTO "BankEntry" (
          "id","bankAccountId","vendorId","direction","date","amountPaise","utr","purpose","proofUrl",
          "state","createdById","idempotencyKey","legacyBankTransferId","reversesId","createdAt"
        ) VALUES ($1,$2,$3,$4,$5::date,$6,$7,$8,$9,$10,$11,$12,$13,$14,CURRENT_TIMESTAMP)
        ON CONFLICT ("id") DO NOTHING
      `, [
        bankEntryId, transfer.bankAccountId, transfer.vendorId, isReversal ? "IN" : "OUT",
        transfer.effectiveDate, amountPaise.toString(), utr, transfer.purpose, transfer.proofUrl,
        isReversal ? "REVERSAL" : transfer.state, transfer.userId,
        `legacy-backfill:bank-transfer:${transfer.id}`, transfer.id,
        isReversal && transfer.reversesId ? `backfill:bank-transfer:${transfer.reversesId}` : null,
      ]);
    }

    const reconciliation = await client.query(`
      WITH legacy_entries AS (
        SELECT custody."id" AS "custodyId",
          COALESCE(SUM(CASE WHEN entry."direction"='in' AND entry."reason"<>'distribution' THEN entry."amountPaise"
                            WHEN entry."direction"='out' AND entry."reason"<>'distribution' THEN -entry."amountPaise"
                            ELSE 0 END),0) AS balance
        FROM "CustodyAccount" custody
        LEFT JOIN "CustodyEntry" entry ON entry."custodyId"=custody."id"
        GROUP BY custody."id"
      ),
      distribution_balance AS (
        SELECT custody."id" AS "custodyId",
          COALESCE(SUM(distribution."amountPaise") FILTER (WHERE distribution."acknowledged"=true),0)
          - COALESCE(SUM(reversal."amountPaise"),0) AS balance
        FROM "CustodyAccount" custody
        LEFT JOIN "CashDistribution" distribution ON distribution."custodyId"=custody."id"
        LEFT JOIN "CashDistributionReversal" reversal ON reversal."distributionId"=distribution."id"
        GROUP BY custody."id"
      ),
      legacy_cash_pool AS (
        SELECT COALESCE(SUM(CASE WHEN receipt."isReversal" THEN -receipt."amountPaise" ELSE receipt."amountPaise" END)
                          FILTER (WHERE receipt."state"<>'REVERSED'),0)
          - COALESCE((SELECT SUM("amountPaise") FROM "CashDistribution"),0)
          + COALESCE((SELECT SUM("amountPaise") FROM "CashDistributionReversal"),0) AS balance
        FROM "CashReceipt" receipt
      ),
      shadow AS (
        SELECT account."id",account."legacyCustodyId",
          COALESCE(SUM(CASE WHEN allocation."side"='IN' THEN allocation."amountPaise" ELSE -allocation."amountPaise" END),0) AS balance
        FROM "CashLedgerAccount" account
        LEFT JOIN "MovementLot" allocation ON allocation."accountId"=account."id"
        GROUP BY account."id",account."legacyCustodyId"
      ),
      unresolved AS (
        SELECT opening."custodyId", -COALESCE(SUM(opening."amountPaise"),0) AS amount
        FROM "OpeningBalance" opening
        WHERE opening."direction"='TO_PAY' AND opening."state"='ACTIVE' AND opening."custodyId" IS NOT NULL
        GROUP BY opening."custodyId"
      ),
      opening_review_flags AS (
        SELECT "custodyAccountId",COUNT(*) FILTER (WHERE "reviewState"='UNRESOLVED') AS unresolved_count
        FROM "CashOpeningReview" GROUP BY "custodyAccountId"
      )
      SELECT shadow."id" AS "cashLedgerAccountId",
        shadow."legacyCustodyId",
        CASE WHEN account."kind"='POOL'
          THEN COALESCE(pool.balance,0) + COALESCE(entry.balance,0)
          ELSE COALESCE(entry.balance,0) + COALESCE(distribution.balance,0)
        END AS "legacyBalance",
        shadow.balance AS "shadowBalance",
        CASE WHEN account."kind"='POOL' THEN 0 ELSE COALESCE(unresolved.amount,0) END AS "unresolvedAmount",
        CASE WHEN account."kind"='POOL' THEN 0 ELSE COALESCE(opening_review_flags.unresolved_count,0) END AS "unresolvedCount"
      FROM shadow
      JOIN "CashLedgerAccount" account ON account."id"=shadow."id"
      LEFT JOIN legacy_entries entry ON entry."custodyId"=shadow."legacyCustodyId"
      LEFT JOIN distribution_balance distribution ON distribution."custodyId"=shadow."legacyCustodyId"
      LEFT JOIN legacy_cash_pool pool ON account."kind"='POOL'
      LEFT JOIN unresolved ON unresolved."custodyId"=shadow."legacyCustodyId"
      LEFT JOIN opening_review_flags ON opening_review_flags."custodyAccountId"=shadow."legacyCustodyId"
    `);

    const report: Array<{ account: string; legacy: string; shadow: string; unresolved: string; difference: string; status: string }> = [];
    for (const row of reconciliation.rows as LegacyRow[]) {
      const legacyBalance = money(row.legacyBalance);
      const shadowBalance = money(row.shadowBalance);
      const unresolvedPaise = money(row.unresolvedAmount);
      const unresolvedCount = money(row.unresolvedCount);
      const difference = legacyBalance - shadowBalance - unresolvedPaise;
      const status = difference !== 0n ? "MISMATCH" : unresolvedCount > 0n ? "BLOCKED" : "MATCHED";
      await client.query(`
        INSERT INTO "CashLedgerBackfillCheck" (
          "id","cashLedgerAccountId","legacyBalancePaise","shadowBalancePaise",
          "unresolvedPaise","differencePaise","status","details","createdAt"
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,CURRENT_TIMESTAMP)
        ON CONFLICT ("id") DO UPDATE SET
          "legacyBalancePaise"=EXCLUDED."legacyBalancePaise",
          "shadowBalancePaise"=EXCLUDED."shadowBalancePaise",
          "unresolvedPaise"=EXCLUDED."unresolvedPaise",
          "differencePaise"=EXCLUDED."differencePaise",
          "status"=EXCLUDED."status",
          "details"=EXCLUDED."details",
          "createdAt"=CURRENT_TIMESTAMP
      `, [
        `backfill-check:${row.cashLedgerAccountId}`, row.cashLedgerAccountId,
        legacyBalance.toString(), shadowBalance.toString(), unresolvedPaise.toString(),
        difference.toString(), status,
        unresolvedCount === 0n ? null : "TO_PAY opening requires Owner classification; it was not converted to a cash lot",
      ]);
      report.push({
        account: row.cashLedgerAccountId,
        legacy: legacyBalance.toString(),
        shadow: shadowBalance.toString(),
        unresolved: unresolvedPaise.toString(),
        difference: difference.toString(),
        status,
      });
    }

    const mismatches = report.filter((row) => row.status === "MISMATCH");
    if (mismatches.length) throw new Error(`Legacy/shadow balance mismatch: ${JSON.stringify(mismatches)}`);
    await client.query("COMMIT");
    console.log(JSON.stringify({ backfilledMovements: backfilledMovementIds.size, reconciliation: report }, null, 2));
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
