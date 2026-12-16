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

async function createVendor(id: string) {
  await pool.query(
    `INSERT INTO "Vendor" ("id","displayName","createdAt","updatedAt") VALUES ($1,$2,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
    [id, `Concurrency test ${id}`],
  );
}

async function createCustodyAccount(id: string) {
  await pool.query(
    `INSERT INTO "CustodyAccount" ("id","name","owner","kind","active","createdAt","updatedAt")
     VALUES ($1,$2,'Concurrency test','OTHER',true,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
    [id, `Concurrency test ${id}`],
  );
}

async function cleanupFixture({
  vendorId,
  custodyId,
  reversalId,
}: {
  vendorId?: string;
  custodyId?: string;
  reversalId?: string;
}) {
  if (reversalId) await pool.query(`DELETE FROM "Reversal" WHERE "id"=$1`, [reversalId]);
  if (custodyId) await pool.query(`DELETE FROM "CustodyEntry" WHERE "custodyId"=$1`, [custodyId]);
  if (vendorId) {
    await pool.query(`DELETE FROM "VendorLedgerEntry" WHERE "vendorId"=$1`, [vendorId]);
    await pool.query(`DELETE FROM "BankTransfer" WHERE "vendorId"=$1`, [vendorId]);
    await pool.query(`DELETE FROM "Vendor" WHERE "id"=$1`, [vendorId]);
  }
  if (custodyId) await pool.query(`DELETE FROM "CustodyAccount" WHERE "id"=$1`, [custodyId]);
}

beforeAll(async () => {
  await pool.query(`
    INSERT INTO "User" ("id","email","passwordHash","name","role","createdAt","updatedAt")
    VALUES ($1,'phase3-concurrency-owner@local.test','test-hash','Concurrency test owner','OWNER',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
    ON CONFLICT ("id") DO NOTHING
  `, [ownerId]);
});

describe("concurrent money writes on PostgreSQL", () => {
  it("allows only one payout when two requests race for the same cash", async () => {
    const custodyId = `concurrency-custody-${randomUUID()}`;
    const firstKey = randomUUID();
    const secondKey = randomUUID();
    const effectiveDate = kolkataDate();
    const openingEntryId = `entry-${randomUUID()}`;

    try {
      await createCustodyAccount(custodyId);
      await pool.query(`
        INSERT INTO "CustodyEntry" ("id","custodyId","direction","amountPaise","reason","date","createdAt","updatedAt")
        VALUES ($1,$2,'in',10000,'opening',$3::date,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
      `, [openingEntryId, custodyId, effectiveDate]);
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
      await pool.query(`
        INSERT INTO "CustodyEntry" ("id","custodyId","direction","amountPaise","reason","date","createdAt","updatedAt")
        VALUES ($1,$2,'in',10000,'opening',$3::date,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
      `, [openingEntryId, custodyId, date]);
      await pool.query(`
        INSERT INTO "VendorLedgerEntry" (
          "id","vendorId","custodyId","userId","kind","state","amountPaise","date","idempotencyKey","createdAt"
        ) VALUES ($1,$2,$3,$4,'CASH_PAYMENT','POSTED',4000,$5::date,$6,CURRENT_TIMESTAMP)
      `, [entryId, vendorId, custodyId, ownerId, date, randomUUID()]);
      await pool.query(`
        INSERT INTO "CustodyEntry" ("id","custodyId","direction","amountPaise","reason","linkedRecord","date","createdAt","updatedAt")
        VALUES ($1,$2,'out',4000,'vendor-cash-payment',$3,$4::date,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
      `, [paymentEntryId, custodyId, entryId, date]);
      await pool.query(`
        INSERT INTO "Reversal" ("id","requesterId","reason","state","entityType","entityId","idempotencyKey","createdAt","updatedAt")
        VALUES ($1,$2,'Concurrency test reversal request','REQUESTED','VendorLedgerEntry',$3,$4,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
      `, [reversalId, ownerId, entryId, randomUUID()]);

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
