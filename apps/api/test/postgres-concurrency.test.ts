import { beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { randomUUID } from "node:crypto";
import { app, pool } from "../src/index";

const ownerId = "test-owner";

function kolkataDate() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((value) => value.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

function shiftedDate(date: string, days: number) {
  const shifted = new Date(`${date}T00:00:00.000Z`);
  shifted.setUTCDate(shifted.getUTCDate() + days);
  return shifted.toISOString().slice(0, 10);
}

async function createVendor(id: string) {
  await pool.query(
    `INSERT INTO "Vendor" ("id","displayName","createdAt","updatedAt") VALUES ($1,$2,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
    [id, `Concurrency test ${id}`],
  );
}

async function createCustodyAccount(id: string, name = `Concurrency test ${id}`) {
  await pool.query(
    `INSERT INTO "CustodyAccount" ("id","name","owner","kind","active","createdAt","updatedAt")
     VALUES ($1,$2,'Concurrency test','OTHER',true,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
    [id, name],
  );
  await pool.query(
    `INSERT INTO "CashLedgerAccount" ("id","name","kind","legacyCustodyId","active","createdAt","updatedAt")
     VALUES ($1,$2,'CUSTODY',$3,true,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
    [`shadow-${id}`, name, id],
  );
}

async function createOpeningCash({
  custodyId,
  openingId,
  lotId,
  amountPaise,
  date,
}: {
  custodyId: string;
  openingId: string;
  lotId: string;
  amountPaise: number;
  date: string;
}) {
  const sourceId = `pg-test:${custodyId}:${openingId}`;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`
      INSERT INTO "CustodyEntry" ("id","custodyId","direction","amountPaise","reason","linkedRecord","date","createdAt","updatedAt")
      VALUES ($1,$2,'in',$3,'opening',$4,$5::date,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
    `, [`entry-${openingId}`, custodyId, amountPaise, openingId, date]);
    await client.query(`
      INSERT INTO "CashLot" ("id","sourceType","sourceId","sourceDate","originalAmountPaise","attributionState","createdAt")
      VALUES ($1,'OPENING',$2,$3::date,$4,'UNATTRIBUTED',CURRENT_TIMESTAMP)
    `, [lotId, sourceId, date, amountPaise]);
    await client.query(`
      INSERT INTO "CashMovement" (
        "id","type","effectiveDate","toAccountId","sourceType","sourceId","amountPaise","idempotencyKey","createdAt"
      ) VALUES ($1,'OPENING',$2::date,$3,'OPENING_BALANCE',$4,$5,$6,CURRENT_TIMESTAMP)
    `, [`movement-${openingId}`, date, `shadow-${custodyId}`, sourceId, amountPaise, `opening:${openingId}`]);
    await client.query(`
      INSERT INTO "MovementLot" ("movementId","lotId","accountId","side","amountPaise")
      VALUES ($1,$2,$3,'IN',$4)
    `, [`movement-${openingId}`, lotId, `shadow-${custodyId}`, amountPaise]);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function cleanupFixture({
  vendorId,
  custodyId,
  custodyIds: additionalCustodyIds = [],
  cashLotSourceIds = [],
  reversalId,
}: {
  vendorId?: string;
  custodyId?: string;
  custodyIds?: string[];
  cashLotSourceIds?: string[];
  reversalId?: string;
}) {
  if (reversalId) await pool.query(`DELETE FROM "Reversal" WHERE "id"=$1`, [reversalId]);
  const custodyIds = [...new Set([...(custodyId ? [custodyId] : []), ...additionalCustodyIds])];
  if (custodyIds.length) {
    const ledgerIds = custodyIds.map((id) => `shadow-${id}`);
    const lotSourcePatterns = [...custodyIds, ...cashLotSourceIds].map((id) => `%${id}%`);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      for (const table of ["CashMovementEvent", "MovementLot", "CashMovement", "CashLot"]) {
        await client.query(`ALTER TABLE "${table}" DISABLE TRIGGER USER`);
      }
      await client.query(`DELETE FROM "CashMovementEvent" WHERE "movementId" IN (SELECT "id" FROM "CashMovement" WHERE "fromAccountId"=ANY($1::text[]) OR "toAccountId"=ANY($1::text[]))`, [ledgerIds]);
      await client.query(`DELETE FROM "MovementLot" WHERE "accountId"=ANY($1::text[])`, [ledgerIds]);
      await client.query(`DELETE FROM "CashMovement" WHERE "fromAccountId"=ANY($1::text[]) OR "toAccountId"=ANY($1::text[])`, [ledgerIds]);
      if (lotSourcePatterns.length) {
        await client.query(`DELETE FROM "CashLot" WHERE "sourceId" LIKE ANY($1::text[])`, [lotSourcePatterns]);
      }
      for (const table of ["CashLot", "CashMovement", "MovementLot", "CashMovementEvent"]) {
        await client.query(`ALTER TABLE "${table}" ENABLE TRIGGER USER`);
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
    await pool.query(`DELETE FROM "CashLedgerAccount" WHERE "legacyCustodyId"=ANY($1::text[])`, [custodyIds]);
    await pool.query(`DELETE FROM "CustodyEntry" WHERE "custodyId"=ANY($1::text[])`, [custodyIds]);
  }
  if (vendorId) {
    await pool.query(`DELETE FROM "VendorLedgerEntry" WHERE "vendorId"=$1`, [vendorId]);
    await pool.query(`DELETE FROM "BankTransfer" WHERE "vendorId"=$1`, [vendorId]);
    await pool.query(`DELETE FROM "Vendor" WHERE "id"=$1`, [vendorId]);
  }
  if (custodyIds.length) await pool.query(`DELETE FROM "CustodyAccount" WHERE "id"=ANY($1::text[])`, [custodyIds]);
}

beforeAll(async () => {
  await pool.query(`
    INSERT INTO "User" ("id","email","passwordHash","name","role","createdAt","updatedAt")
    VALUES ($1,'phase3-concurrency-owner@local.test','test-hash','Concurrency test owner','OWNER',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
    ON CONFLICT ("id") DO NOTHING
  `, [ownerId]);
});

describe("concurrent money writes on PostgreSQL", () => {
  it("shows a bank UTR only for a single-vendor Exchange link", async () => {
    const vendorId = `trace-vendor-${randomUUID()}`;
    const otherVendorId = `trace-other-vendor-${randomUUID()}`;
    const custodyId = `trace-custody-${randomUUID()}`;
    const receiptIds = [`trace-receipt-valid-${randomUUID()}`, `trace-receipt-unproven-${randomUUID()}`];
    const transferIds = [`trace-transfer-valid-${randomUUID()}`, `trace-transfer-wrong-vendor-${randomUUID()}`];
    const exchangeIds = [`trace-exchange-valid-${randomUUID()}`, `trace-exchange-wrong-vendor-${randomUUID()}`];
    const movementIds = [`trace-movement-valid-${randomUUID()}`, `trace-movement-unproven-${randomUUID()}`];
    const vendorName = `Concurrency test ${vendorId}`;
    const date = kolkataDate();
    const client = await pool.connect();

    try {
      await createVendor(vendorId);
      await createVendor(otherVendorId);
      await createCustodyAccount(custodyId);
      await client.query("BEGIN");
      for (let index = 0; index < receiptIds.length; index += 1) {
        await client.query(`
          INSERT INTO "CashReceipt" (
            "id","vendorId","userId","date","amountPaise","receivedBy","purpose","state",
            "idempotencyKey","createdAt","updatedAt"
          ) VALUES ($1,$2,$3,$4::date,1000,'Test custodian','Trace source test','FULLY_DISTRIBUTED',$5,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
        `, [receiptIds[index], vendorId, ownerId, date, randomUUID()]);
        await client.query(`
          INSERT INTO "CashLot" (
            "id","sourceType","sourceId","sourceDate","originalAmountPaise","attributionState",
            "vendorId","createdById","createdAt"
          ) VALUES ($1,'RECEIPT',$2,$3::date,1000,'ATTRIBUTED',$4,$5,CURRENT_TIMESTAMP)
        `, [`trace-lot-${receiptIds[index]}`, receiptIds[index], date, vendorId, ownerId]);
        await client.query(`
          INSERT INTO "CashMovement" (
            "id","type","effectiveDate","toAccountId","vendorId","sourceType","sourceId",
            "amountPaise","userId","idempotencyKey","createdAt"
          ) VALUES ($1,'RECEIPT',$2::date,$3,$4,'CASH_RECEIPT',$5,1000,$6,$7,CURRENT_TIMESTAMP)
        `, [movementIds[index], date, `shadow-${custodyId}`, vendorId, receiptIds[index], ownerId, `trace:${receiptIds[index]}`]);
        await client.query(`
          INSERT INTO "MovementLot" ("movementId","lotId","accountId","side","amountPaise")
          VALUES ($1,$2,$3,'IN',1000)
        `, [movementIds[index], `trace-lot-${receiptIds[index]}`, `shadow-${custodyId}`]);
      }
      for (let index = 0; index < transferIds.length; index += 1) {
        await client.query(`
          INSERT INTO "BankTransfer" (
            "id","vendorId","userId","date","amountPaise","utr","purpose","state",
            "idempotencyKey","createdAt","updatedAt"
          ) VALUES ($1,$2,$3,$4::date,1000,$5,'Trace source test','POSTED',$6,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
        `, [
          transferIds[index], index === 0 ? vendorId : otherVendorId, ownerId, date,
          index === 0 ? "UTR-VALID-TRACE" : "UTR-WRONG-VENDOR",
          randomUUID(),
        ]);
      }
      await client.query(`
        INSERT INTO "Exchange" ("id","vendorId","status","purpose","transferIds","receiptIds","createdAt","updatedAt")
        VALUES
          ($1,$2,'OPEN','Valid trace',ARRAY[$3]::text[],ARRAY[$4]::text[],CURRENT_TIMESTAMP,CURRENT_TIMESTAMP),
          ($5,$2,'OPEN','Wrong vendor trace',ARRAY[$6]::text[],ARRAY[$7]::text[],CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
      `, [
        exchangeIds[0], vendorId, transferIds[0], receiptIds[0],
        exchangeIds[1], transferIds[1], receiptIds[1],
      ]);
      await client.query("COMMIT");

      const ledger = await request(app)
        .get(`/cash-ledger/accounts/${custodyId}/entries`)
        .set("x-test-role", "OWNER");
      expect(ledger.status, JSON.stringify(ledger.body)).toBe(200);
      const sourceTraces = ledger.body.items.map((entry: { sourceLots: Array<{ sourceLabel: string; utr: string }> }) => {
        const { sourceLabel, utr } = entry.sourceLots[0];
        return { sourceLabel, utr };
      });
      expect(sourceTraces).toContainEqual({ sourceLabel: vendorName, utr: "UTR-VALID-TRACE" });
      expect(sourceTraces).toContainEqual({ sourceLabel: vendorName, utr: "UTR not linked" });
    } catch (error) {
      if (client) await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
      await pool.query(`DELETE FROM "Exchange" WHERE "id"=ANY($1::text[])`, [exchangeIds]);
      await pool.query(`DELETE FROM "CashReceipt" WHERE "id"=ANY($1::text[])`, [receiptIds]);
      await pool.query(`DELETE FROM "BankTransfer" WHERE "id"=ANY($1::text[])`, [transferIds]);
      await cleanupFixture({ vendorId, custodyId, cashLotSourceIds: receiptIds });
      await pool.query(`DELETE FROM "Vendor" WHERE "id"=$1`, [otherVendorId]);
    }
  });

  it("allows only one payout when two requests race for the same cash", async () => {
    const custodyId = `concurrency-custody-${randomUUID()}`;
    const firstKey = randomUUID();
    const secondKey = randomUUID();
    const effectiveDate = kolkataDate();
    const openingEntryId = `entry-${randomUUID()}`;

    try {
      await createCustodyAccount(custodyId);
      await createOpeningCash({
        custodyId,
        openingId: openingEntryId,
        lotId: `lot-${openingEntryId}`,
        amountPaise: 10000,
        date: effectiveDate,
      });
      const responses = await Promise.all([firstKey, secondKey].map((idempotencyKey) =>
        request(app).post("/custody/transfers").set("x-test-role", "OWNER").send({
          fromCustodyId: custodyId,
          externalDestination: `Concurrent payout ${idempotencyKey}`,
          amountPaise: 7000,
          date: effectiveDate,
          purpose: "Concurrency test payout",
          idempotencyKey,
        }),
      ));

      expect(responses.map((response) => response.status).sort()).toEqual([201, 409]);
      const result = await pool.query(`
        SELECT SUM(CASE WHEN "direction"='in' THEN "amountPaise" ELSE -"amountPaise" END) AS balance
        FROM "CustodyEntry" WHERE "custodyId"=$1 AND "reason"<>'distribution'
      `, [custodyId]);
      expect(BigInt(result.rows[0].balance)).toBe(3000n);
    } finally {
      await cleanupFixture({ custodyId });
    }
  });

  it("replays a double-submitted transfer instead of creating or rejecting a second write", async () => {
    const vendorId = `concurrency-vendor-${randomUUID()}`;
    const idempotencyKey = randomUUID();
    const date = kolkataDate();

    try {
      await createVendor(vendorId);
      const body = {
        vendorId,
        date,
        amountPaise: 10000,
        utr: `UTR-${randomUUID()}`,
        purpose: "Concurrency test transfer",
        idempotencyKey,
      };
      const responses = await Promise.all([
        request(app).post("/transfers").set("x-test-role", "OWNER").send(body),
        request(app).post("/transfers").set("x-test-role", "OWNER").send(body),
      ]);

      expect(responses.map((response) => response.status).sort()).toEqual([200, 201]);
      const count = await pool.query(`SELECT COUNT(*) AS count FROM "BankTransfer" WHERE "idempotencyKey"=$1`, [idempotencyKey]);
      expect(Number(count.rows[0].count)).toBe(1);
    } finally {
      await cleanupFixture({ vendorId });
    }
  });

  it("keeps a transfer unspendable in transit and rejection restores the same lot", async () => {
    const fromCustodyId = `transit-from-${randomUUID()}`;
    const toCustodyId = `transit-to-${randomUUID()}`;
    const openingId = `transit-opening-${randomUUID()}`;
    const lotId = `transit-lot-${randomUUID()}`;
    const date = kolkataDate();

    try {
      await createCustodyAccount(fromCustodyId, `Home transit test ${fromCustodyId}`);
      await createCustodyAccount(toCustodyId, `Office transit test ${toCustodyId}`);
      await createOpeningCash({
        custodyId: fromCustodyId,
        openingId,
        lotId,
        amountPaise: 10000,
        date,
      });
      const transfer = await request(app).post("/custody/transfers").set("x-test-role", "OWNER").send({
        fromCustodyId,
        toCustodyId,
        amountPaise: 6000,
        date,
        purpose: "In-transit rejection integration test",
        idempotencyKey: randomUUID(),
      });
      expect(transfer.status, JSON.stringify(transfer.body)).toBe(201);
      expect(transfer.body.state).toBe("IN_TRANSIT");

      const destinationLedger = await request(app)
        .get(`/cash-ledger/accounts/${toCustodyId}/entries`)
        .set("x-test-role", "OWNER");
      expect(destinationLedger.status, JSON.stringify(destinationLedger.body)).toBe(200);
      expect(destinationLedger.body).toMatchObject({
        closingBalancePaise: "0",
        inTransitPaise: "6000",
      });
      expect(destinationLedger.body.inTransit).toHaveLength(1);
      const originalMovementId = destinationLedger.body.inTransit[0].movementId;

      const rejected = await request(app)
        .post(`/custody/transfers/${transfer.body.linkedRecord}/reject`)
        .set("x-test-role", "OWNER")
        .send({ reason: "Destination did not receive the cash" });
      expect(rejected.status, JSON.stringify(rejected.body)).toBe(200);

      const allocations = await pool.query(`
        SELECT movement."type",movement."id",allocation."lotId",allocation."accountId",
          allocation."side",allocation."amountPaise"
        FROM "CashMovement" movement
        JOIN "MovementLot" allocation ON allocation."movementId"=movement."id"
        WHERE movement."id"=$1 OR movement."reversesId"=$1
        ORDER BY movement."sequence",allocation."side"
      `, [originalMovementId]);
      expect(allocations.rows.map((row) => [
        row.type, row.lotId, row.accountId, row.side, String(row.amountPaise),
      ])).toEqual([
        ["TRANSFER", lotId, `shadow-${fromCustodyId}`, "OUT", "6000"],
        ["REVERSAL", lotId, `shadow-${fromCustodyId}`, "IN", "6000"],
      ]);
      const balances = await pool.query(`
        SELECT
          COALESCE((SELECT SUM(CASE WHEN "direction"='in' THEN "amountPaise" ELSE -"amountPaise" END)
            FROM "CustodyEntry" WHERE "custodyId"=$1 AND "reason"<>'distribution'),0) AS legacy_from,
          COALESCE((SELECT SUM(CASE WHEN "side"='IN' THEN "amountPaise" ELSE -"amountPaise" END)
            FROM "MovementLot" WHERE "accountId"=$2),0) AS shadow_from,
          COALESCE((SELECT SUM(CASE WHEN "direction"='in' THEN "amountPaise" ELSE -"amountPaise" END)
            FROM "CustodyEntry" WHERE "custodyId"=$3 AND "reason"<>'distribution'),0) AS legacy_to,
          COALESCE((SELECT SUM(CASE WHEN "side"='IN' THEN "amountPaise" ELSE -"amountPaise" END)
            FROM "MovementLot" WHERE "accountId"=$4),0) AS shadow_to
      `, [fromCustodyId, `shadow-${fromCustodyId}`, toCustodyId, `shadow-${toCustodyId}`]);
      expect(BigInt(balances.rows[0].legacy_from)).toBe(10000n);
      expect(BigInt(balances.rows[0].shadow_from)).toBe(10000n);
      expect(BigInt(balances.rows[0].legacy_to)).toBe(0n);
      expect(BigInt(balances.rows[0].shadow_to)).toBe(0n);
    } finally {
      await cleanupFixture({ custodyIds: [fromCustodyId, toCustodyId] });
    }
  });

  it("restores partial cash returns to the original lots in reverse payment order", async () => {
    const vendorId = `return-vendor-${randomUUID()}`;
    const custodyId = `return-custody-${randomUUID()}`;
    const date = kolkataDate();
    const olderLotId = `return-lot-older-${randomUUID()}`;
    const newerLotId = `return-lot-newer-${randomUUID()}`;
    let paymentEntryId = "";
    let paymentMovementId = "";

    try {
      await createVendor(vendorId);
      await createCustodyAccount(custodyId);
      await createOpeningCash({
        custodyId,
        openingId: `older-${custodyId}`,
        lotId: olderLotId,
        amountPaise: 4000,
        date: shiftedDate(date, -2),
      });
      await createOpeningCash({
        custodyId,
        openingId: `newer-${custodyId}`,
        lotId: newerLotId,
        amountPaise: 6000,
        date: shiftedDate(date, -1),
      });
      const payment = await request(app).post("/vendor-entries").set("x-test-role", "OWNER").send({
        vendorId,
        custodyId,
        kind: "CASH_PAYMENT",
        date,
        amountPaise: 7000,
        note: "Cash return integration test",
        idempotencyKey: randomUUID(),
      });
      expect(payment.status, JSON.stringify(payment.body)).toBe(201);
      paymentEntryId = payment.body.id;
      const movement = await pool.query(
        `SELECT "id" FROM "CashMovement" WHERE "sourceType"='VENDOR_LEDGER_ENTRY' AND "sourceId"=$1`,
        [paymentEntryId],
      );
      paymentMovementId = movement.rows[0].id;

      const idempotencyKey = randomUUID();
      const returnBody = { amountPaise: 2000, date, idempotencyKey };
      const duplicateReturns = await Promise.all([
        request(app).post(`/cash-movements/${paymentMovementId}/returns`).set("x-test-role", "OWNER").send(returnBody),
        request(app).post(`/cash-movements/${paymentMovementId}/returns`).set("x-test-role", "OWNER").send(returnBody),
      ]);
      expect(duplicateReturns.map((response) => response.status).sort()).toEqual([200, 201]);
      expect(duplicateReturns[0].body.id).toBe(duplicateReturns[1].body.id);

      const secondReturn = await request(app).post(`/cash-movements/${paymentMovementId}/returns`)
        .set("x-test-role", "OWNER")
        .send({ amountPaise: 3000, date, idempotencyKey: randomUUID() });
      expect(secondReturn.status, JSON.stringify(secondReturn.body)).toBe(201);

      const allocations = await pool.query(`
        SELECT movement."sequence",allocation."lotId",allocation."amountPaise"
        FROM "CashMovement" movement
        JOIN "MovementLot" allocation ON allocation."movementId"=movement."id" AND allocation."side"='IN'
        JOIN "CashLot" lot ON lot."id"=allocation."lotId"
        WHERE movement."type"='RETURN' AND movement."reversesId"=$1
        ORDER BY movement."sequence",lot."sourceDate" DESC,lot."createdAt" DESC,lot."id" DESC
      `, [paymentMovementId]);
      expect(allocations.rows.map((row) => [row.lotId, String(row.amountPaise)])).toEqual([
        [newerLotId, "2000"],
        [newerLotId, "1000"],
        [olderLotId, "2000"],
      ]);
      const balance = await pool.query(`
        SELECT
          (SELECT SUM(CASE WHEN "direction"='in' THEN "amountPaise" ELSE -"amountPaise" END)
            FROM "CustodyEntry" WHERE "custodyId"=$1 AND "reason"<>'distribution') AS legacy,
          (SELECT SUM(CASE WHEN "side"='IN' THEN "amountPaise" ELSE -"amountPaise" END)
            FROM "MovementLot" WHERE "accountId"=$2) AS shadow,
          (SELECT SUM("amountPaise") FROM "VendorLedgerEntry" WHERE "vendorId"=$3 AND "kind"='CASH_RETURN') AS returned
      `, [custodyId, `shadow-${custodyId}`, vendorId]);
      expect(BigInt(balance.rows[0].legacy)).toBe(8000n);
      expect(BigInt(balance.rows[0].shadow)).toBe(8000n);
      expect(BigInt(balance.rows[0].returned)).toBe(5000n);
    } finally {
      await cleanupFixture({ vendorId, custodyId });
    }
  });

  it("posts one counter-entry when two Owners approve the same reversal concurrently", async () => {
    const vendorId = `concurrency-vendor-${randomUUID()}`;
    const custodyId = `concurrency-custody-${randomUUID()}`;
    const entryId = `vendor-entry-${randomUUID()}`;
    const reversalId = `reversal-${randomUUID()}`;
    const openingEntryId = `entry-${randomUUID()}`;
    const paymentEntryId = `entry-${randomUUID()}`;
    const date = kolkataDate();

    try {
      await createVendor(vendorId);
      await createCustodyAccount(custodyId);
      await createOpeningCash({
        custodyId,
        openingId: openingEntryId,
        lotId: `lot-${openingEntryId}`,
        amountPaise: 10000,
        date,
      });
      const fixtureClient = await pool.connect();
      try {
        await fixtureClient.query("BEGIN");
        await fixtureClient.query(`
        INSERT INTO "VendorLedgerEntry" (
          "id","vendorId","custodyId","userId","kind","state","amountPaise","date","idempotencyKey","createdAt"
        ) VALUES ($1,$2,$3,$4,'CASH_PAYMENT','POSTED',4000,$5::date,$6,CURRENT_TIMESTAMP)
        `, [entryId, vendorId, custodyId, ownerId, date, randomUUID()]);
        await fixtureClient.query(`
        INSERT INTO "CustodyEntry" ("id","custodyId","direction","amountPaise","reason","linkedRecord","date","createdAt","updatedAt")
        VALUES ($1,$2,'out',4000,'vendor-cash-payment',$3,$4::date,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
        `, [paymentEntryId, custodyId, entryId, date]);
        await fixtureClient.query(`
        INSERT INTO "CashMovement" (
          "id","type","effectiveDate","fromAccountId","vendorId","sourceType","sourceId",
          "amountPaise","vendorDeltaPaise","idempotencyKey","createdAt"
        ) VALUES ($1,'PAYMENT',$2::date,$3,$4,'VENDOR_LEDGER_ENTRY',$5,4000,-4000,$6,CURRENT_TIMESTAMP)
        `, [`cash-payment-${entryId}`, date, `shadow-${custodyId}`, vendorId, entryId, `payment:${entryId}`]);
        await fixtureClient.query(`
        INSERT INTO "MovementLot" ("movementId","lotId","accountId","side","amountPaise")
        VALUES ($1,$2,$3,'OUT',4000)
        `, [`cash-payment-${entryId}`, `lot-${openingEntryId}`, `shadow-${custodyId}`]);
        await fixtureClient.query(`
        INSERT INTO "Reversal" ("id","requesterId","reason","state","entityType","entityId","idempotencyKey","createdAt","updatedAt")
        VALUES ($1,$2,'Concurrency test reversal request','REQUESTED','VendorLedgerEntry',$3,$4,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
        `, [reversalId, ownerId, entryId, randomUUID()]);
        await fixtureClient.query("COMMIT");
      } catch (error) {
        await fixtureClient.query("ROLLBACK");
        throw error;
      } finally {
        fixtureClient.release();
      }

      const responses = await Promise.all([1, 2].map(() =>
        request(app).post(`/reversals/${reversalId}/approve`).set("x-test-role", "OWNER").send({ reason: "Concurrent approval test" }),
      ));

      expect(responses.map((response) => response.status)).toEqual([200, 200]);
      const reversals = await pool.query(`
        SELECT COUNT(*) AS count FROM "VendorLedgerEntry"
        WHERE "reversesId"=$1 AND "isReversal"=true
      `, [entryId]);
      expect(Number(reversals.rows[0].count)).toBe(1);
      const balance = await pool.query(`
        SELECT SUM(CASE WHEN "direction"='in' THEN "amountPaise" ELSE -"amountPaise" END) AS balance
        FROM "CustodyEntry" WHERE "custodyId"=$1 AND "reason"<>'distribution'
      `, [custodyId]);
      expect(BigInt(balance.rows[0].balance)).toBe(10000n);
    } finally {
      await cleanupFixture({ vendorId, custodyId, reversalId });
    }
  });
});
