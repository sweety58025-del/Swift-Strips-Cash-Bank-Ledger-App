import { afterEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { randomUUID } from "node:crypto";
import { app, pool } from "../src/index";

const clientQuery = vi.fn();

afterEach(() => {
  vi.restoreAllMocks();
  clientQuery.mockReset();
});

function mockClient(
  implementation: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[]; rowCount: number }>,
) {
  clientQuery.mockImplementation(implementation);
  vi.spyOn(pool, "connect").mockResolvedValue({
    query: clientQuery,
    release: vi.fn(),
  } as never);
}

describe("two-way ledger gap reproductions", () => {
  it("G1: records source-lot allocations for a custody transfer", async () => {
    mockClient(async (sql) => {
      if (sql.includes('SELECT "id","name" FROM "CustodyAccount"')) {
        return { rows: [{ id: "home", name: "Home" }, { id: "office", name: "Office" }], rowCount: 2 };
      }
      if (sql.includes('SELECT "id" FROM "CashLedgerAccount" WHERE "legacyCustodyId"')) {
        return { rows: [{ id: "shadow-home" }], rowCount: 1 };
      }
      if (sql.includes('FROM "CashLedgerAccount"') && sql.includes('"kind"=\'POOL\'')) {
        return { rows: [{ id: "shadow-pool" }], rowCount: 1 };
      }
      if (sql.includes('FROM "CashLot" lot')) {
        return { rows: [{ id: "lot-receipt", sourceDate: "2026-12-01", balance: "100000" }], rowCount: 1 };
      }
      if (sql.includes('SUM(event."deltaPaise")')) {
        return { rows: [{ effectiveDate: "2026-12-01", deltaPaise: "100000" }], rowCount: 1 };
      }
      if (sql.includes('FROM "CashMovement" movement') && sql.includes('GROUP BY movement."effectiveDate"')) {
        return { rows: [{ effectiveDate: "2026-12-01", deltaPaise: "100000" }], rowCount: 1 };
      }
      if (sql.includes('FROM "CashReceipt" receipt')) {
        return { rows: [{ balance: "0" }], rowCount: 1 };
      }
      if (sql.includes('FROM "CustodyEntry" WHERE "custodyId"=$1')) {
        return { rows: [{ balance: "100000" }], rowCount: 1 };
      }
      if (sql.includes('FROM "MovementLot" WHERE "accountId"=$1')) {
        return { rows: [{ balance: "100000" }], rowCount: 1 };
      }
      if (sql.includes('FROM "MovementLot" allocation WHERE allocation."accountId"=$1')) {
        return { rows: [{ balance: "0" }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    });

    const response = await request(app).post("/custody/transfers").set("x-test-role", "OWNER").send({
      fromCustodyId: "home",
      toCustodyId: "office",
      amountPaise: 25000,
      date: "2026-12-10",
      idempotencyKey: "00000000-0000-4000-8000-000000000101",
    });

    expect(response.status, JSON.stringify(response.body)).toBe(201);
    expect(clientQuery.mock.calls.some(([sql]) => String(sql).includes('INSERT INTO "MovementLot"'))).toBe(true);
  });

  it("G2: exposes pending exchange match candidates with partial amounts and age", async () => {
    const response = await request(app).get("/exchange-matches").set("x-test-role", "OWNER");
    expect(response.status).toBe(200);
    expect(response.body).toHaveProperty("bankEntries");
    expect(response.body).toHaveProperty("cashEntries");
  });

  it("G3: exposes company-bank account ledger entries", async () => {
    await pool.query(`
      INSERT INTO "User" ("id","email","passwordHash","name","role","createdAt","updatedAt")
      VALUES ('test-owner','gap-owner@local.test','test-hash','Gap test owner','OWNER',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
      ON CONFLICT ("id") DO NOTHING
    `);
    const bank = await request(app).post("/bank-accounts").set("x-test-role", "OWNER").send({
      name: "Gap test bank",
      bankName: "Example Bank",
      accountNo: `1234${BigInt(`0x${randomUUID().replaceAll("-", "")}`).toString().slice(0, 8)}`,
    });
    expect(bank.status, JSON.stringify(bank.body)).toBe(201);
    const response = await request(app).get(`/bank-accounts/${bank.body.id}/ledger`).set("x-test-role", "CEO");
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      balanceType: "RECORDED_TRANSACTIONS",
      openingPaise: "0",
      closingPaise: "0",
      items: [],
    });
  });

  it("G4: exposes party records and ledgers instead of only free-text recipients", async () => {
    await pool.query(`
      INSERT INTO "User" ("id","email","passwordHash","name","role","createdAt","updatedAt")
      VALUES ('test-owner','gap-owner@local.test','test-hash','Gap test owner','OWNER',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
      ON CONFLICT ("id") DO NOTHING
    `);
    const created = await request(app).post("/parties").set("x-test-role", "OWNER").send({
      name: `Gap test person ${randomUUID()}`,
      kind: "PERSON",
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const response = await request(app).get("/parties").set("x-test-role", "OWNER");
    expect(response.status).toBe(200);
    expect(response.body.items.some((party: { id: string }) => party.id === created.body.id)).toBe(true);
    const ledger = await request(app).get(`/parties/${created.body.id}/ledger`).set("x-test-role", "OWNER");
    expect(ledger.status).toBe(200);
    expect(ledger.body).toMatchObject({ netPaidPaise: "0", items: [] });
  });

  it("G5: records a return against the original cash payment", async () => {
    mockClient(async (sql) => {
      if (sql.includes('SELECT "id" FROM "VendorLedgerEntry" WHERE "idempotencyKey"')) {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes('FROM "CashMovement" movement') && sql.includes('JOIN "VendorLedgerEntry" entry')) {
        return {
          rows: [{
            movementId: "payment-1",
            effectiveDate: "2026-12-01",
            fromAccountId: "shadow-home",
            amountPaise: "40000",
            vendorId: "vendor-1",
            vendorEntryId: "vendor-entry-1",
            custodyId: "home",
            displayName: "Vendor One",
          }],
          rowCount: 1,
        };
      }
      if (sql.includes('SELECT COALESCE(SUM(CASE WHEN "isReversal"')) {
        return { rows: [{ amount: "0" }], rowCount: 1 };
      }
      if (sql.includes('AS amount') && sql.includes('FROM "CashMovement"')) {
        return { rows: [{ amount: "0" }], rowCount: 1 };
      }
      if (sql.includes('FROM "MovementLot" originalLot')) {
        return { rows: [{ lotId: "lot-1", amountPaise: "40000" }], rowCount: 1 };
      }
      if (sql.includes('FROM "CashMovement" movement') && sql.includes('GROUP BY lot."lotId"')) {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes('SELECT "id" FROM "CashLedgerAccount" WHERE "legacyCustodyId"')) {
        return { rows: [{ id: "shadow-home" }], rowCount: 1 };
      }
      if (sql.includes('SELECT "id","legacyCustodyId" FROM "CashLedgerAccount"')) {
        return { rows: [{ id: "shadow-pool", legacyCustodyId: "cash-pool" }], rowCount: 1 };
      }
      if (sql.includes('FROM "CashReceipt" receipt')) return { rows: [{ balance: "0" }], rowCount: 1 };
      if (sql.includes('FROM "CustodyEntry" WHERE "custodyId"=$1')) return { rows: [{ balance: "0" }], rowCount: 1 };
      if (sql.includes('FROM "MovementLot" WHERE "accountId"=$1')) return { rows: [{ balance: "0" }], rowCount: 1 };
      if (sql.includes('FROM "MovementLot" allocation WHERE allocation."accountId"=$1')) return { rows: [{ balance: "0" }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    });
    const response = await request(app)
      .post("/cash-movements/payment-1/returns")
      .set("x-test-role", "ACCOUNTS")
      .send({ amountPaise: 10000, date: "2026-12-10", idempotencyKey: "00000000-0000-4000-8000-000000000105" });
    expect(response.status, JSON.stringify(response.body)).toBe(201);
  });

  it("G6: blocks approval of a receipt reversal while acknowledged distributions depend on it", async () => {
    mockClient(async (sql) => {
      if (sql.includes('FROM "Reversal"') && sql.includes("FOR UPDATE")) {
        return { rows: [{ id: "reversal-1", entityType: "CashReceipt", entityId: "receipt-1", state: "REQUESTED" }], rowCount: 1 };
      }
      if (sql.includes('FROM "CashReceipt"') && sql.includes('WHERE "id"=$1')) {
        return { rows: [{ id: "receipt-1", amountPaise: "100000", state: "POSTED", isReversal: false }], rowCount: 1 };
      }
      if (sql.includes('FROM "CashDistribution"') && sql.includes('"receiptId"')) {
        return { rows: [{ id: "distribution-1" }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    });

    const response = await request(app)
      .post("/reversals/reversal-1/approve")
      .set("x-test-role", "OWNER")
      .send({ reason: "Receipt has an acknowledged dependent distribution" });

    expect(response.status).toBe(409);
    expect(response.body.dependents).toContain("distribution-1");
    expect(clientQuery.mock.calls.some(([sql]) => sql === "COMMIT")).toBe(false);
  });

  it("G11: posts a linked vendor-payment counter-entry only after Owner approval", async () => {
    mockClient(async (sql) => {
      if (sql.includes('FROM "Reversal"') && sql.includes('WHERE "id"=$1 FOR UPDATE')) {
        return {
          rows: [{
            id: "reversal-1",
            entityType: "VendorLedgerEntry",
            entityId: "entry-1",
            state: "REQUESTED",
            reason: "Correcting the vendor cash payment",
          }],
          rowCount: 1,
        };
      }
      if (sql.includes('FROM "VendorLedgerEntry"') && sql.includes('WHERE "id"=$1 FOR UPDATE')) {
        return {
          rows: [{
            id: "entry-1",
            vendorId: "vendor-1",
            custodyId: "home",
            kind: "CASH_PAYMENT",
            state: "POSTED",
            isReversal: false,
            amountPaise: "25000",
            date: "2026-12-10",
            createdAt: new Date("2026-12-10T10:00:00.000Z"),
          }],
          rowCount: 1,
        };
      }
      if (sql.includes('SELECT "id" FROM "CashMovement" WHERE "sourceType"=\'VENDOR_LEDGER_ENTRY\'')) {
        return { rows: [{ id: "cash-payment-1" }], rowCount: 1 };
      }
      if (sql.includes('SELECT * FROM "CashMovement" WHERE "id"=$1 FOR UPDATE')) {
        return {
          rows: [{
            id: "cash-payment-1",
            type: "PAYMENT",
            effectiveDate: "2026-12-10",
            fromAccountId: "shadow-home",
            toAccountId: null,
            vendorId: "vendor-1",
            amountPaise: "25000",
            vendorDeltaPaise: "-25000",
          }],
          rowCount: 1,
        };
      }
      if (sql.includes('FROM "CashMovementEvent"') && sql.includes('ORDER BY "createdAt" DESC')) {
        return { rows: [{ state: "ACKNOWLEDGED" }], rowCount: 1 };
      }
      if (sql.includes('FROM "MovementLot"') && sql.includes('WHERE "movementId"=$1 ORDER BY')) {
        return { rows: [{ lotId: "lot-1", accountId: "shadow-home", side: "OUT", amountPaise: "25000" }], rowCount: 1 };
      }
      if (sql.includes('SELECT "id" FROM "CashLedgerAccount" WHERE "legacyCustodyId"')) {
        return { rows: [{ id: "shadow-home" }], rowCount: 1 };
      }
      if (sql.includes('FROM "CashLedgerAccount"') && sql.includes('WHERE "id"=ANY')) {
        return { rows: [{ legacyCustodyId: "home" }], rowCount: 1 };
      }
      if (sql.includes('SELECT "id","legacyCustodyId" FROM "CashLedgerAccount"')) {
        return { rows: [{ id: "shadow-pool", legacyCustodyId: "cash-pool" }], rowCount: 1 };
      }
      if (sql.includes('FROM "CashReceipt" receipt')) return { rows: [{ balance: "0" }], rowCount: 1 };
      if (sql.includes('FROM "CustodyEntry" WHERE "custodyId"=$1')) return { rows: [{ balance: "10000" }], rowCount: 1 };
      if (sql.includes('FROM "MovementLot" WHERE "accountId"=$1')) return { rows: [{ balance: "10000" }], rowCount: 1 };
      if (sql.includes('FROM "MovementLot" allocation WHERE allocation."accountId"=$1')) return { rows: [{ balance: "0" }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    });

    const response = await request(app)
      .post("/reversals/reversal-1/approve")
      .set("x-test-role", "OWNER")
      .send({ reason: "Source payment verified against the receipt" });

    expect(response.status, JSON.stringify(response.body)).toBe(200);
    const vendorReversal = clientQuery.mock.calls.find(([sql]) =>
      String(sql).includes('INSERT INTO "VendorLedgerEntry"'),
    );
    expect(String(vendorReversal?.[0])).toContain('"isReversal"');
    expect(String(vendorReversal?.[0])).toContain('"reversesId"');
    expect(vendorReversal?.[1]).toContain("entry-1");
    expect(clientQuery.mock.calls.some(([sql]) => String(sql).includes('UPDATE "VendorLedgerEntry"'))).toBe(false);
    expect(clientQuery.mock.calls.some(([sql]) => String(sql).includes('INSERT INTO "CustodyEntry"') && String(sql).includes("'reversal'"))).toBe(true);
  });

  it("G7: rejects a backdated cash outflow that makes a later account balance negative", async () => {
    mockClient(async (sql) => {
      if (sql.includes('SELECT "id","name" FROM "CustodyAccount"')) {
        return { rows: [{ id: "home", name: "Home" }, { id: "office", name: "Office" }], rowCount: 2 };
      }
      if (sql.includes('SUM(event."deltaPaise")')) {
        return {
          rows: [
            { effectiveDate: "2026-12-01", deltaPaise: "100000" },
            { effectiveDate: "2026-12-12", deltaPaise: "-70000" },
          ],
          rowCount: 2,
        };
      }
      return { rows: [], rowCount: 0 };
    });

    const response = await request(app).post("/custody/transfers").set("x-test-role", "OWNER").send({
      fromCustodyId: "home",
      toCustodyId: "office",
      amountPaise: 50000,
      date: "2026-12-10",
      idempotencyKey: "00000000-0000-4000-8000-000000000107",
    });
    expect(response.status).toBe(409);
  });

  it.each([
    ["/receipts", {
      vendorId: "vendor-1",
      date: "2026-12-10",
      amountPaise: 10000,
      receivedBy: "Accounts",
      purpose: "Cash return",
      idempotencyKey: "00000000-0000-4000-8000-000000000108",
    }],
    ["/transfers", {
      vendorId: "vendor-1",
      date: "2026-12-10",
      amountPaise: 10000,
      utr: "UTR-CLOSED-0001",
      purpose: "Bank transfer",
      idempotencyKey: "00000000-0000-4000-8000-000000000118",
    }],
  ] as const)("G8: rejects %s posted on an approved closed day", async (path, body) => {
    mockClient(async (sql) => {
      if (sql.includes('FROM "DayClose"')) return { rows: [{ id: "close-1" }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    });

    const response = await request(app).post(path).set("x-test-role", "OWNER").send(body);
    expect(response.status).toBe(409);
  });

  it("G9: rejects a duplicate UTR even when the company bank account is omitted", async () => {
    mockClient(async (sql) => {
      if (sql.includes('FROM "BankTransfer"') && sql.includes('"utr"')) {
        return { rows: [{ id: "transfer-existing" }], rowCount: 1 };
      }
      if (sql.includes('FROM "Vendor" v')) {
        return { rows: [{ status: "ACTIVE", vendorBankAccountId: null }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    });

    const response = await request(app).post("/transfers").set("x-test-role", "OWNER").send({
      vendorId: "vendor-1",
      date: "2026-12-10",
      amountPaise: 10000,
      utr: "UTR-DUP-0001",
      purpose: "Site expense",
      idempotencyKey: "00000000-0000-4000-8000-000000000109",
    });
    expect(response.status).toBe(409);
  });

  it("G10: presents reversal approvals in an Owner queue", async () => {
    const response = await request(app).get("/approvals/reversals").set("x-test-role", "OWNER");
    expect(response.status).toBe(200);
  });

  it("allows CEO to view the reversal approval queue", async () => {
    const response = await request(app).get("/approvals/reversals").set("x-test-role", "CEO");
    expect(response.status).toBe(200);
  });

  it("rejects reuse of a reversal idempotency key with different content", async () => {
    mockClient(async (sql) => {
      if (sql.includes('FROM "Reversal" WHERE "idempotencyKey"')) {
        return {
          rows: [{
            id: "reversal-existing",
            state: "REQUESTED",
            entityType: "BankTransfer",
            entityId: "transfer-existing",
            reason: "Original reversal reason is long enough",
          }],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 0 };
    });

    const response = await request(app)
      .post("/entries/transfer-other/reverse")
      .set("x-test-role", "ACCOUNTS")
      .send({
        entity: "BankTransfer",
        reason: "A different reversal reason that is long enough",
        idempotencyKey: "00000000-0000-4000-8000-000000000121",
      });

    expect(response.status).toBe(409);
    expect(clientQuery.mock.calls.some(([sql]) => sql === "COMMIT")).toBe(false);
  });

  it.each([
    ["VendorLedgerEntry", { id: "entry-1", isReversal: false, state: "POSTED" }],
    ["CustodyMovement", {
      id: "entry-1",
      linkedRecord: "movement-1",
      reason: "custody-transfer",
      direction: "out",
      custodyId: "home",
      amountPaise: "10000",
      date: "2026-12-10",
      createdAt: new Date("2026-12-10T10:00:00.000Z"),
    }],
    ["CashDistribution", { id: "entry-1", acknowledged: true }],
  ] as const)("G11: allows an Accounts user to request reversal of %s", async (entity, source) => {
      mockClient(async (sql) => {
        if (sql.includes('FROM "Reversal"')) return { rows: [], rowCount: 0 };
        if (entity === "CustodyMovement" && sql.includes('FROM "CustodyEntry"')) return { rows: [source], rowCount: 1 };
        if (sql.includes(`FROM "${entity}"`)) return { rows: [source], rowCount: 1 };
        return { rows: [], rowCount: 0 };
      });
      const response = await request(app)
        .post("/entries/entry-1/reverse")
        .set("x-test-role", "ACCOUNTS")
        .send({
          entity,
          reason: "Correcting the recorded cash movement with approval",
          idempotencyKey: "00000000-0000-4000-8000-000000000111",
        });
      expect(response.status).toBe(202);
  });

  it("G12: exposes day-close count, difference, approval and lock state", async () => {
    const response = await request(app).get("/day-close?date=2026-12-10").set("x-test-role", "OWNER");
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      date: "2026-12-10",
      status: expect.any(String),
      systemPaise: expect.any(String),
      currentSystemPaise: expect.any(String),
      inTransitPaise: expect.any(String),
    });
  });

  it.fails("G13 (deferred: proof attachments in the first release): persists submitted proof references on a bank transfer", async () => {
    mockClient(async (sql) => {
      if (sql.includes('FROM "Vendor" v')) {
        return { rows: [{ status: "ACTIVE", vendorBankAccountId: null }], rowCount: 1 };
      }
      if (sql.includes('FROM "BankAccount"')) return { rows: [{ id: "bank-1" }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    });

    await request(app).post("/transfers").set("x-test-role", "OWNER").send({
      vendorId: "vendor-1",
      date: "2026-12-10",
      amountPaise: 10000,
      utr: "UTR-PROOF-0001",
      bankAccountId: "bank-1",
      purpose: "Site expense",
      proofUrl: "private://proof/transfer-1",
      idempotencyKey: "00000000-0000-4000-8000-000000000113",
    });

    const transferInsert = clientQuery.mock.calls.find(([sql]) => String(sql).includes('INSERT INTO "BankTransfer"'));
    expect(String(transferInsert?.[0])).toContain('"proofUrl"');
    expect(transferInsert?.[1]).toContain("private://proof/transfer-1");
  });

  it("G14: creates Home and Office custody accounts from migrations without a seed", async () => {
    const result = await pool.query(`
      SELECT COUNT(*) AS count FROM "CustodyAccount"
      WHERE "name" IN ('Home Custody','Office Cash Box')
    `);
    expect(Number(result.rows[0].count)).toBe(2);
  });
});
