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

function retainAppendOnlyFixture(_fixture: {
  vendorId?: string;
  custodyId?: string;
  custodyIds?: string[];
  cashLotSourceIds?: string[];
  reversalId?: string;
}) {
  // Posted ledger fixtures are append-only and use generated IDs in the disposable test database.
}

beforeAll(async () => {
  await pool.query(`
    INSERT INTO "User" ("id","email","passwordHash","name","role","createdAt","updatedAt")
    VALUES ($1,'phase3-concurrency-owner@local.test','test-hash','Concurrency test owner','OWNER',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
    ON CONFLICT ("id") DO NOTHING
  `, [ownerId]);
  await pool.query(`
    INSERT INTO "User" ("id","email","passwordHash","name","role","createdAt","updatedAt")
    VALUES ('test-accounts','phase3-concurrency-accounts@local.test','test-hash','Concurrency test Accounts','ACCOUNTS',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
    ON CONFLICT ("id") DO NOTHING
  `);
  await pool.query(`
    INSERT INTO "User" ("id","email","passwordHash","name","role","createdAt","updatedAt")
    VALUES ('test-ceo','phase3-concurrency-ceo@local.test','test-hash','Concurrency test CEO','CEO',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
    ON CONFLICT ("id") DO NOTHING
  `);
});

describe("concurrent money writes on PostgreSQL", () => {
  it("shows a bank UTR only for a single-vendor Exchange link", async () => {
    const vendorId = `trace-vendor-${randomUUID()}`;
    const custodyId = `trace-custody-${randomUUID()}`;
    const vendorName = `Concurrency test ${vendorId}`;
    const validUtr = `UTR-VALID-${randomUUID()}`;
    const date = kolkataDate();

    try {
      await createVendor(vendorId);
      await createCustodyAccount(custodyId);
      const exchange = await request(app).post("/exchanges").set("x-test-role", "OWNER").send({
        vendorId,
        date,
        amountPaise: 1000,
        utr: validUtr,
        purpose: "Trace source test",
        idempotencyKey: randomUUID(),
        receipt: {
          amountPaise: 1000,
          receivedBy: "Test custodian",
          idempotencyKey: randomUUID(),
          distributions: [{ custodyId, amountPaise: 1000, handedTo: "Test custodian" }],
        },
      });
      expect(exchange.status, JSON.stringify(exchange.body)).toBe(201);
      const unlinkedReceipt = await request(app).post("/receipts").set("x-test-role", "OWNER").send({
        vendorId,
        date,
        amountPaise: 1000,
        receivedBy: "Test custodian",
        purpose: "Unlinked source test",
        idempotencyKey: randomUUID(),
        distributions: [{ custodyId, amountPaise: 1000, handedTo: "Test custodian" }],
      });
      expect(unlinkedReceipt.status, JSON.stringify(unlinkedReceipt.body)).toBe(201);

      const ledger = await request(app)
        .get(`/cash-ledger/accounts/${custodyId}/entries`)
        .set("x-test-role", "OWNER");
      expect(ledger.status, JSON.stringify(ledger.body)).toBe(200);
      const sourceTraces = ledger.body.items.map((entry: { sourceLots: Array<{ sourceLabel: string; utr: string }> }) => {
        const { sourceLabel, utr } = entry.sourceLots[0];
        return { sourceLabel, utr };
      });
      expect(sourceTraces).toContainEqual({ sourceLabel: vendorName, utr: validUtr });
      expect(sourceTraces).toContainEqual({ sourceLabel: vendorName, utr: "UTR not linked" });
    } finally {
      retainAppendOnlyFixture({ vendorId, custodyId });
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
      retainAppendOnlyFixture({ custodyId });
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
      retainAppendOnlyFixture({ vendorId });
    }
  });

  it("supports partial many-to-many matches without changing money balances", async () => {
    const vendorId = `match-vendor-${randomUUID()}`;
    const date = kolkataDate();
    const transferIds: string[] = [];
    const receiptIds: string[] = [];
    const matchIds: string[] = [];
    const cashMovementCount = await pool.query(`SELECT COUNT(*) AS count FROM "CashMovement"`);

    await createVendor(vendorId);
    for (const amountPaise of [5000, 4000]) {
      const transfer = await request(app).post("/transfers").set("x-test-role", "OWNER").send({
        vendorId,
        date,
        amountPaise,
        utr: `UTR-MATCH-${randomUUID()}`,
        purpose: "Matching integration test",
        idempotencyKey: randomUUID(),
      });

      expect(transfer.status, JSON.stringify(transfer.body)).toBe(201);
      transferIds.push(transfer.body.id);
    }
    for (const amountPaise of [3000, 4000]) {
      const receipt = await request(app).post("/receipts").set("x-test-role", "OWNER").send({
        vendorId,
        date,
        amountPaise,
        receivedBy: "Matching test",
        purpose: "Matching integration test",
        idempotencyKey: randomUUID(),
      });
      expect(receipt.status, JSON.stringify(receipt.body)).toBe(201);
      receiptIds.push(receipt.body.id);
    }
    const bankEntries = await pool.query(
      `SELECT "id" FROM "BankEntry" WHERE "legacyBankTransferId"=ANY($1::text[]) ORDER BY array_position($1::text[],"legacyBankTransferId")`,
      [transferIds],
    );
    const matches = [
      [bankEntries.rows[0].id, receiptIds[0], 2000],
      [bankEntries.rows[0].id, receiptIds[1], 1000],
      [bankEntries.rows[1].id, receiptIds[0], 500],
    ] as const;
    for (const [bankEntryId, cashReceiptId, amountPaise] of matches) {
      const response = await request(app).post("/exchange-matches").set("x-test-role", "ACCOUNTS").send({
        bankEntryId,
        cashReceiptId,
        amountPaise,
        date,
        idempotencyKey: randomUUID(),
      });
      expect(response.status, JSON.stringify(response.body)).toBe(201);
      matchIds.push(response.body.id);
    }
    const excessive = await request(app).post("/exchange-matches").set("x-test-role", "OWNER").send({
      bankEntryId: bankEntries.rows[0].id,
      cashReceiptId: receiptIds[0],
      amountPaise: 501,
      date,
      idempotencyKey: randomUUID(),
    });
    expect(excessive.status).toBe(409);

    const pending = await request(app).get("/exchange-matches").set("x-test-role", "CEO");
    expect(pending.status).toBe(200);
    expect(pending.body.bankEntries.find((entry: { id: string }) => entry.id === bankEntries.rows[0].id)).toMatchObject({
      matchedPaise: "3000",
      pendingPaise: "2000",
    });
    expect(pending.body.cashEntries.find((entry: { id: string }) => entry.id === receiptIds[0])).toMatchObject({
      matchedPaise: "2500",
      pendingPaise: "500",
    });
    expect(Number(pending.body.bankEntries.find((entry: { id: string }) => entry.id === bankEntries.rows[0].id).ageDays)).toBeGreaterThanOrEqual(0);
    const cashMovementCountAfter = await pool.query(`SELECT COUNT(*) AS count FROM "CashMovement"`);
    expect(Number(cashMovementCountAfter.rows[0].count)).toBe(Number(cashMovementCount.rows[0].count) + 2);
    expect(matchIds).toHaveLength(3);
    retainAppendOnlyFixture({ vendorId });
  });

  it("posts incoming bank entries, matches cash payments, and requires reversal approval", async () => {
    const vendorId = `incoming-bank-vendor-${randomUUID()}`;
    const custodyId = `incoming-bank-custody-${randomUUID()}`;
    const date = kolkataDate();
    const matchAmountPaise = 3000;
    await createVendor(vendorId);
    await createCustodyAccount(custodyId);
    await createOpeningCash({
      custodyId,
      openingId: randomUUID(),
      lotId: `incoming-bank-lot-${randomUUID()}`,
      amountPaise: 5000,
      date,
    });

    const payment = await request(app).post("/vendor-entries").set("x-test-role", "OWNER").send({
      vendorId,
      kind: "CASH_PAYMENT",
      custodyId,
      date,
      amountPaise: matchAmountPaise,
      note: "Cash counterpart for incoming bank payment",
      idempotencyKey: randomUUID(),
    });
    expect(payment.status, JSON.stringify(payment.body)).toBe(201);
    const cashMovementId = `cash-movement-vendor-payment-${payment.body.id}`;
    const bankEntryBody = {
      vendorId,
      date,
      amountPaise: matchAmountPaise,
      utr: `UTR-IN-${randomUUID()}`,
      purpose: "Incoming bank payment",
      idempotencyKey: randomUUID(),
    };
    const bankEntry = await request(app).post("/bank-entries").set("x-test-role", "ACCOUNTS").send(bankEntryBody);
    expect(bankEntry.status, JSON.stringify(bankEntry.body)).toBe(201);
    expect(bankEntry.body.direction).toBe("IN");
    const replay = await request(app).post("/bank-entries").set("x-test-role", "OWNER").send(bankEntryBody);
    expect(replay.status, JSON.stringify(replay.body)).toBe(200);
    expect(replay.body.id).toBe(bankEntry.body.id);

    const beforeMatch = await request(app).get(`/vendors/${vendorId}/ledger`).set("x-test-role", "OWNER");
    expect(beforeMatch.body.runningPaise).toBe("0");
    const openingPreview = await request(app).get(`/vendors/${vendorId}/opening-balance`).set("x-test-role", "OWNER");
    expect(openingPreview.body.currentBalancePaise).toBe("0");
    const vendorList = await request(app).get("/vendors").set("x-test-role", "OWNER");
    expect(vendorList.body.items.find((vendor: { id: string }) => vendor.id === vendorId).netPaise).toBe("0");
    const match = await request(app).post("/exchange-matches").set("x-test-role", "ACCOUNTS").send({
      bankEntryId: bankEntry.body.id,
      cashMovementId,
      amountPaise: matchAmountPaise,
      date,
      idempotencyKey: randomUUID(),
    });
    expect(match.status, JSON.stringify(match.body)).toBe(201);
    const afterMatch = await request(app).get(`/vendors/${vendorId}/ledger`).set("x-test-role", "OWNER");
    expect(afterMatch.body.runningPaise).toBe(beforeMatch.body.runningPaise);

    const blockedEntry = await request(app).post(`/entries/${encodeURIComponent(bankEntry.body.id)}/reverse`)
      .set("x-test-role", "ACCOUNTS")
      .send({
        entity: "BankEntry",
        reason: "Correct this incoming bank record with its linked payment",
        idempotencyKey: randomUUID(),
      });
    expect(blockedEntry.status).toBe(202);
    const blockedApproval = await request(app).post(`/reversals/${blockedEntry.body.id}/approve`)
      .set("x-test-role", "CEO").send({});
    expect(blockedApproval.status).toBe(409);
    expect(blockedApproval.body.dependents).toContain(match.body.id);

    const secondEntry = await request(app).post("/bank-entries").set("x-test-role", "OWNER").send({
      ...bankEntryBody,
      amountPaise: 2000,
      utr: `UTR-IN-REV-${randomUUID()}`,
      idempotencyKey: randomUUID(),
    });
    expect(secondEntry.status).toBe(201);
    const reversalRequest = await request(app).post(`/entries/${encodeURIComponent(secondEntry.body.id)}/reverse`)
      .set("x-test-role", "ACCOUNTS")
      .send({
        entity: "BankEntry",
        reason: "Correct this unlinked incoming bank entry now",
        idempotencyKey: randomUUID(),
      });
    expect(reversalRequest.status).toBe(202);
    const approved = await request(app).post(`/reversals/${reversalRequest.body.id}/approve`)
      .set("x-test-role", "CEO").send({});
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    const afterReversal = await request(app).get(`/vendors/${vendorId}/ledger`).set("x-test-role", "OWNER");
    expect(afterReversal.body.runningPaise).toBe("0");
    const bankReversal = await pool.query(`SELECT "direction","reversesId" FROM "BankEntry" WHERE "reversesId"=$1`, [secondEntry.body.id]);
    expect(bankReversal.rows).toEqual([{ direction: "OUT", reversesId: secondEntry.body.id }]);
    retainAppendOnlyFixture({ vendorId, custodyId });
  });

  it("reconciles company bank entries and records party-linked cash spending", async () => {
    const bank = await request(app).post("/bank-accounts").set("x-test-role", "OWNER").send({
      name: `Ledger bank ${randomUUID()}`,
      bankName: "Example Bank",
      accountNo: `9876${BigInt(`0x${randomUUID().replaceAll("-", "")}`).toString().slice(0, 8)}`,
    });
    expect(bank.status, JSON.stringify(bank.body)).toBe(201);
    const vendorId = `bank-ledger-vendor-${randomUUID()}`;
    await createVendor(vendorId);
    const date = kolkataDate();
    const transfer = await request(app).post("/transfers").set("x-test-role", "OWNER").send({
      vendorId,
      date,
      amountPaise: 5000,
      utr: `UTR-LEDGER-OUT-${randomUUID()}`,
      bankAccountId: bank.body.id,
      purpose: "Company bank ledger test",
      idempotencyKey: randomUUID(),
    });
    expect(transfer.status, JSON.stringify(transfer.body)).toBe(201);
    const incoming = await request(app).post("/bank-entries").set("x-test-role", "OWNER").send({
      vendorId,
      bankAccountId: bank.body.id,
      date,
      amountPaise: 2000,
      utr: `UTR-LEDGER-IN-${randomUUID()}`,
      purpose: "Company bank ledger test",
      idempotencyKey: randomUUID(),
    });
    expect(incoming.status, JSON.stringify(incoming.body)).toBe(201);
    const bankLedger = await request(app).get(`/bank-accounts/${bank.body.id}/ledger`).set("x-test-role", "CEO");
    expect(bankLedger.status).toBe(200);
    expect(bankLedger.body).toMatchObject({
      balanceType: "RECORDED_TRANSACTIONS",
      currentPaise: "-3000",
    });
    expect(bankLedger.body.items.map((entry: { direction: string }) => entry.direction)).toEqual(["OUT", "IN"]);

    const party = await request(app).post("/parties").set("x-test-role", "OWNER").send({
      name: `Expense party ${randomUUID()}`,
      kind: "EXPENSE_HEAD",
    });
    expect(party.status, JSON.stringify(party.body)).toBe(201);
    const custodyId = `party-custody-${randomUUID()}`;
    await createCustodyAccount(custodyId);
    await createOpeningCash({
      custodyId,
      openingId: randomUUID(),
      lotId: `party-lot-${randomUUID()}`,
      amountPaise: 5000,
      date,
    });
    const expenseKey = randomUUID();
    const expense = await request(app).post("/custody/transfers").set("x-test-role", "ACCOUNTS").send({
      fromCustodyId: custodyId,
      partyId: party.body.id,
      amountPaise: 3000,
      date,
      purpose: "Office supplies",
      idempotencyKey: expenseKey,
    });
    expect(expense.status, JSON.stringify(expense.body)).toBe(201);
    const partyMovement = await pool.query(`SELECT "id","partyId" FROM "CashMovement" WHERE "sourceId"=$1`, [expense.body.linkedRecord]);
    expect(partyMovement.rows).toHaveLength(1);
    expect(partyMovement.rows[0].partyId).toBe(party.body.id);
    const partyLedger = await request(app).get(`/parties/${party.body.id}/ledger`).set("x-test-role", "OWNER");
    expect(partyLedger.status).toBe(200);
    expect(partyLedger.body.netPaidPaise).toBe("3000");

    const reversal = await request(app).post(`/entries/${encodeURIComponent(expense.body.linkedRecord)}/reverse`)
      .set("x-test-role", "ACCOUNTS")
      .send({
        entity: "CustodyMovement",
        reason: "Reverse this expense after the vendor corrected the record",
        idempotencyKey: randomUUID(),
      });
    expect(reversal.status).toBe(202);
    const approved = await request(app).post(`/reversals/${reversal.body.id}/approve`).set("x-test-role", "CEO").send({});
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    const reversedPartyLedger = await request(app).get(`/parties/${party.body.id}/ledger`).set("x-test-role", "OWNER");
    expect(reversedPartyLedger.body.netPaidPaise).toBe("0");
    retainAppendOnlyFixture({ vendorId, custodyId });
  });

  it("stores private, idempotent proofs and keeps their database metadata append-only", async () => {
    const vendorId = `proof-vendor-${randomUUID()}`;
    await createVendor(vendorId);
    const transfer = await request(app).post("/transfers").set("x-test-role", "OWNER").send({
      vendorId,
      date: kolkataDate(),
      amountPaise: 2500,
      utr: `PROOF-${randomUUID()}`,
      purpose: "Proof attachment test",
      idempotencyKey: randomUUID(),
    });
    expect(transfer.status, JSON.stringify(transfer.body)).toBe(201);
    const idempotencyKey = randomUUID();
    const proofBytes = Buffer.from("%PDF-1.7\nSwift Ledger test proof");
    const upload = () => request(app).post("/proofs")
      .set("x-test-role", "OWNER")
      .field("entityType", "BANK_TRANSFER")
      .field("entityId", transfer.body.id)
      .field("idempotencyKey", idempotencyKey)
      .attach("file", proofBytes, { filename: "bank-proof.pdf", contentType: "application/pdf" });

    const forbidden = await request(app).post("/proofs")
      .set("x-test-role", "CEO")
      .field("entityType", "BANK_TRANSFER")
      .field("entityId", transfer.body.id)
      .field("idempotencyKey", randomUUID())
      .attach("file", proofBytes, { filename: "bank-proof.pdf", contentType: "application/pdf" });
    expect(forbidden.status).toBe(403);

    const created = await upload();
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const duplicate = await upload();
    expect(duplicate.status).toBe(200);
    expect(duplicate.body).toMatchObject({ id: created.body.id, idempotent: true });

    const listing = await request(app).get(`/proofs?entityType=BANK_TRANSFER&entityId=${transfer.body.id}`).set("x-test-role", "CEO");
    expect(listing.status).toBe(200);
    expect(listing.body.items).toHaveLength(1);
    const vendorListing = await request(app).get(`/proofs?vendorId=${vendorId}`).set("x-test-role", "CEO");
    expect(vendorListing.status).toBe(200);
    expect(vendorListing.body.items.some((proof: { id: string }) => proof.id === created.body.id)).toBe(true);
    const file = await request(app).get(`/proofs/${created.body.id}/file`).set("x-test-role", "ACCOUNTS");
    expect(file.status).toBe(200);
    expect(file.headers["content-type"]).toContain("application/pdf");
    expect(file.headers["x-content-type-options"]).toBe("nosniff");

    const unsupported = await request(app).post("/proofs")
      .set("x-test-role", "OWNER")
      .field("entityType", "BANK_TRANSFER")
      .field("entityId", transfer.body.id)
      .field("idempotencyKey", randomUUID())
      .attach("file", Buffer.from("not a PDF"), { filename: "fake.pdf", contentType: "application/pdf" });
    expect(unsupported.status).toBe(415);
    const oversized = await request(app).post("/proofs")
      .set("x-test-role", "OWNER")
      .field("entityType", "BANK_TRANSFER")
      .field("entityId", transfer.body.id)
      .field("idempotencyKey", randomUUID())
      .attach("file", Buffer.alloc(10 * 1024 * 1024 + 1), { filename: "large.pdf", contentType: "application/pdf" });
    expect(oversized.status).toBe(413);
    await expect(pool.query(`UPDATE "ProofAttachment" SET "originalName"='changed' WHERE "id"=$1`, [created.body.id]))
      .rejects.toMatchObject({ code: "P0001" });
  });

  it("exports vendor statements and pending reconciliation as CSV and Excel", async () => {
    const vendorId = `report-vendor-${randomUUID()}`;
    await createVendor(vendorId);
    const date = kolkataDate();
    const utr = `REPORT-${randomUUID()}`;
    const transfer = await request(app).post("/transfers").set("x-test-role", "OWNER").send({
      vendorId,
      date,
      amountPaise: 7500,
      utr,
      purpose: "Report export test",
      idempotencyKey: randomUUID(),
    });
    expect(transfer.status, JSON.stringify(transfer.body)).toBe(201);
    const statementCsv = await request(app)
      .get(`/reports/vendor-statement?vendorId=${vendorId}&format=csv`)
      .set("x-test-role", "CEO");
    expect(statementCsv.status).toBe(200);
    expect(statementCsv.headers["content-disposition"]).toContain(".csv");
    expect(statementCsv.text).toContain(utr);
    expect(statementCsv.text).toContain("Running balance (paise)");

    const statementXlsx = await request(app)
      .get(`/reports/vendor-statement?vendorId=${vendorId}&format=xlsx`)
      .set("x-test-role", "CEO");
    expect(statementXlsx.status).toBe(200);
    expect(statementXlsx.headers["content-type"]).toContain("spreadsheetml.sheet");
    expect(Number(statementXlsx.headers["content-length"])).toBeGreaterThan(1000);

    const reconciliationCsv = await request(app).get("/reports/reconciliation?format=csv").set("x-test-role", "ACCOUNTS");
    expect(reconciliationCsv.status).toBe(200);
    expect(reconciliationCsv.text).toContain(utr);
    expect(reconciliationCsv.text).toContain("Pending (paise)");
    const reconciliationXlsx = await request(app).get("/reports/reconciliation?format=xlsx").set("x-test-role", "ACCOUNTS");
    expect(reconciliationXlsx.status).toBe(200);
    expect(reconciliationXlsx.headers["content-type"]).toContain("spreadsheetml.sheet");
    expect(Number(reconciliationXlsx.headers["content-length"])).toBeGreaterThan(1000);
  });

  it("counts, approves, and date-locks a cash close", async () => {
    const date = shiftedDate(kolkataDate(), -200);
    const preview = await request(app).get(`/day-close?date=${date}`).set("x-test-role", "OWNER");
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    expect(preview.body.systemPaise).toBe("0");
    const countKey = randomUUID();
    const countBody = {
      date,
      countedPaise: 0,
      idempotencyKey: countKey,
    };
    const counted = await request(app).post("/day-close/count").set("x-test-role", "ACCOUNTS").send(countBody);
    expect(counted.status, JSON.stringify(counted.body)).toBe(201);
    expect(counted.body).toMatchObject({ status: "COUNTED", differencePaise: "0" });
    const replay = await request(app).post("/day-close/count").set("x-test-role", "OWNER").send(countBody);
    expect(replay.status).toBe(200);
    expect(replay.body.id).toBe(counted.body.id);
    const forbiddenApproval = await request(app).post(`/day-close/${date}/approve`).set("x-test-role", "CEO").send({});
    expect(forbiddenApproval.status).toBe(403);
    const approved = await request(app).post(`/day-close/${date}/approve`).set("x-test-role", "OWNER").send({});
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    const vendorId = `day-close-vendor-${randomUUID()}`;
    await createVendor(vendorId);
    const lockedTransfer = await request(app).post("/transfers").set("x-test-role", "OWNER").send({
      vendorId,
      date,
      amountPaise: 1000,
      utr: `UTR-LOCK-${randomUUID()}`,
      purpose: "Must not post on a closed day",
      idempotencyKey: randomUUID(),
    });
    expect(lockedTransfer.status).toBe(409);
    const finalClose = await request(app).get(`/day-close?date=${date}`).set("x-test-role", "OWNER");
    expect(finalClose.body).toMatchObject({ status: "APPROVED", differencePaise: "0" });

    const differenceDate = shiftedDate(date, 1);
    const differenceKey = randomUUID();
    const missingReason = await request(app).post("/day-close/count").set("x-test-role", "ACCOUNTS").send({
      date: differenceDate,
      countedPaise: 100,
      idempotencyKey: differenceKey,
    });
    expect(missingReason.status).toBe(400);
    const reasonedCount = await request(app).post("/day-close/count").set("x-test-role", "ACCOUNTS").send({
      date: differenceDate,
      countedPaise: 100,
      reason: "Physical cash exceeded recorded cash",
      idempotencyKey: differenceKey,
    });
    expect(reasonedCount.status, JSON.stringify(reasonedCount.body)).toBe(201);
    expect(reasonedCount.body.differencePaise).toBe("100");
    const approvedDifference = await request(app).post(`/day-close/${differenceDate}/approve`)
      .set("x-test-role", "OWNER").send({});
    expect(approvedDifference.status).toBe(200);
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
      retainAppendOnlyFixture({ custodyIds: [fromCustodyId, toCustodyId] });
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
      retainAppendOnlyFixture({ vendorId, custodyId });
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
      retainAppendOnlyFixture({ vendorId, custodyId, reversalId });
    }
  });
});
