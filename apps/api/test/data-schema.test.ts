import { afterEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { app, pool } from "../src/index";

const previousEncryptionKey = process.env.VENDOR_ACCOUNT_ENCRYPTION_KEY;
const previousHashSalt = process.env.VENDOR_ACCOUNT_HASH_SALT;
const clientQuery = vi.fn();

afterEach(() => {
  vi.restoreAllMocks();
  clientQuery.mockReset();
  if (previousEncryptionKey === undefined) delete process.env.VENDOR_ACCOUNT_ENCRYPTION_KEY;
  else process.env.VENDOR_ACCOUNT_ENCRYPTION_KEY = previousEncryptionKey;
  if (previousHashSalt === undefined) delete process.env.VENDOR_ACCOUNT_HASH_SALT;
  else process.env.VENDOR_ACCOUNT_HASH_SALT = previousHashSalt;
});

function mockDatabase() {
  clientQuery.mockImplementation(async (sql: string) => {
    if (sql.includes('SELECT v."status",account."id"')) {
      return { rows: [{ status: "ACTIVE", vendorBankAccountId: "vendor-bank-1" }], rowCount: 1 };
    }
    if (sql.includes('SELECT "id" FROM "BankAccount"')) {
      return { rows: [{ id: "bank-1" }], rowCount: 1 };
    }
    if (sql.includes('SELECT "id" FROM "CustodyAccount"')) {
      return { rows: [{ id: "office" }], rowCount: 1 };
    }
    if (sql.includes('SELECT * FROM "BankTransfer"')) {
      return {
        rows: [{
          id: "transfer-1",
          vendorId: "vendor-1",
          vendorBankAccountId: "vendor-bank-1",
          bankAccountId: "bank-1",
          userId: "user-1",
          date: new Date("2026-12-10T00:00:00.000Z"),
          amountPaise: "10000",
          utr: "UTR123456",
          state: "POSTED",
          isReversal: false,
        }],
        rowCount: 1,
      };
    }
    return { rows: [], rowCount: 0 };
  });
  vi.spyOn(pool, "connect").mockResolvedValue({ query: clientQuery, release: vi.fn() } as never);
  vi.spyOn(pool, "query").mockResolvedValue({ rows: [], rowCount: 0 } as never);
}

describe("writes against the migrated vendor schema", () => {
  it("creates a vendor and an encrypted primary bank account", async () => {
    process.env.VENDOR_ACCOUNT_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
    process.env.VENDOR_ACCOUNT_HASH_SALT = "test-hash-salt-long-enough";
    mockDatabase();

    const response = await request(app).post("/vendors").set("x-test-role", "OWNER").send({
      name: "Example Supplier",
      phone: "9876543210",
      bankHolder: "Example Supplier",
      bankName: "Example Bank",
      accountNo: "123456789012",
      ifsc: "ABCD0123456",
      gstinPan: "27AAPFU0939F1ZV",
      idempotencyKey: "00000000-0000-4000-8000-000000000001",
    });

    expect(response.status).toBe(201);
    const vendorInsert = clientQuery.mock.calls.find(([sql]) => String(sql).includes('INSERT INTO "Vendor"'));
    expect(vendorInsert?.[0]).toContain('"displayName"');
    expect(vendorInsert?.[0]).toContain('"legalName"');
    expect(vendorInsert?.[0]).toContain('"gstin"');
    expect(vendorInsert?.[1][2]).toBe("Example Supplier");
    expect(vendorInsert?.[1][4]).toBe("27AAPFU0939F1ZV");
    expect(vendorInsert?.[1][5]).toBe("AAPFU0939F");
    const accountInsert = clientQuery.mock.calls.find(([sql]) => String(sql).includes('INSERT INTO "VendorBankAccount"'));
    expect(accountInsert?.[0]).toContain('"accountNoHash"');
    expect(accountInsert?.[1][3]).toMatch(/^enc:v1:/);
    const auditInsert = clientQuery.mock.calls.find(([sql]) => String(sql).includes('INSERT INTO "AuditLog"'));
    expect(auditInsert?.[1][2]).not.toContain("123456789012");
  });

  it("creates transfer and receipt legs atomically as one exchange", async () => {
    mockDatabase();

    const response = await request(app).post("/exchanges").set("x-test-role", "OWNER").send({
      vendorId: "vendor-1",
      date: "2026-12-10",
      amountPaise: 10000,
      utr: "UTR123456",
      bankAccountId: "bank-1",
      purpose: "Supplies",
      idempotencyKey: "00000000-0000-4000-8000-000000000004",
      receipt: {
        amountPaise: 5000,
        receivedBy: "Accounts",
        idempotencyKey: "00000000-0000-4000-8000-000000000005",
        distributions: [{ custodyId: "office", amountPaise: 5000, handedTo: "Office Custodian" }],
      },
    });

    expect(response.status).toBe(201);
    expect(response.body).toMatchObject({ transferId: expect.any(String), receiptId: expect.any(String) });
    const exchangeInsert = clientQuery.mock.calls.find(([sql]) => String(sql).includes('INSERT INTO "Exchange"'));
    expect(exchangeInsert?.[0]).toContain('"transferIds"');
    expect(exchangeInsert?.[0]).toContain('"receiptIds"');
    expect(exchangeInsert?.[1][3]).toEqual([response.body.transferId]);
    expect(exchangeInsert?.[1][4]).toEqual([response.body.receiptId]);
    expect(clientQuery.mock.calls.some(([sql]) => sql === "COMMIT")).toBe(true);
  });

  it("allows an exchange with only a bank-transfer leg", async () => {
    mockDatabase();

    const response = await request(app).post("/exchanges").set("x-test-role", "OWNER").send({
      vendorId: "vendor-1",
      date: "2026-12-10",
      amountPaise: 10000,
      utr: "UTR123456",
      bankAccountId: "bank-1",
      purpose: "Supplies",
      idempotencyKey: "00000000-0000-4000-8000-000000000009",
    });

    expect(response.status).toBe(201);
    expect(response.body.receiptId).toBeNull();
    const exchangeInsert = clientQuery.mock.calls.find(([sql]) => String(sql).includes('INSERT INTO "Exchange"'));
    expect(exchangeInsert?.[1][4]).toEqual([]);
    expect(clientQuery.mock.calls.some(([sql]) => sql === "COMMIT")).toBe(true);
  });

  it("rejects an exchange when the receipt distribution is incomplete", async () => {
    const connect = vi.spyOn(pool, "connect");
    const response = await request(app).post("/exchanges").set("x-test-role", "OWNER").send({
      vendorId: "vendor-1",
      date: "2026-12-10",
      amountPaise: 10000,
      utr: "UTR123456",
      bankAccountId: "bank-1",
      purpose: "Supplies",
      idempotencyKey: "00000000-0000-4000-8000-000000000006",
      receipt: {
        amountPaise: 5000,
        receivedBy: "Accounts",
        idempotencyKey: "00000000-0000-4000-8000-000000000007",
        distributions: [{ custodyId: "office", amountPaise: 4000, handedTo: "Office Custodian" }],
      },
    });

    expect(response.status).toBe(400);
    expect(connect).not.toHaveBeenCalled();
  });

  it("prevents transfers from vendors requiring review", async () => {
    clientQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('SELECT v."status",account."id"')) {
        return { rows: [{ status: "NEEDS_REVIEW", vendorBankAccountId: "vendor-bank-1" }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    });
    vi.spyOn(pool, "connect").mockResolvedValue({ query: clientQuery, release: vi.fn() } as never);

    const response = await request(app).post("/transfers").set("x-test-role", "OWNER").send({
      vendorId: "vendor-1",
      date: "2026-12-10",
      amountPaise: 10000,
      utr: "UTR123456",
      bankAccountId: "bank-1",
      purpose: "Supplies",
      idempotencyKey: "00000000-0000-4000-8000-000000000008",
    });

    expect(response.status).toBe(400);
    expect(response.body.error).toContain("reviewed");
    expect(clientQuery.mock.calls.some(([sql]) => String(sql).includes('INSERT INTO "BankTransfer"'))).toBe(false);
  });

  it("includes the selected vendor bank account when recording a transfer", async () => {
    mockDatabase();

    const response = await request(app).post("/transfers").set("x-test-role", "OWNER").send({
      vendorId: "vendor-1",
      date: "2026-12-10",
      amountPaise: 10000,
      utr: "UTR123456",
      bankAccountId: "bank-1",
      purpose: "Supplies",
      idempotencyKey: "00000000-0000-4000-8000-000000000002",
    });

    expect(response.status).toBe(201);
    const transferInsert = clientQuery.mock.calls.find(([sql]) => String(sql).includes('INSERT INTO "BankTransfer"'));
    expect(transferInsert?.[0]).toContain('"vendorBankAccountId"');
    expect(transferInsert?.[1][2]).toBe("vendor-bank-1");
  });

  it("carries the vendor bank account into transfer reversals", async () => {
    mockDatabase();

    const response = await request(app).post("/entries/transfer-1/reverse").set("x-test-role", "OWNER").send({
      entity: "BankTransfer",
      reason: "Correcting an incorrectly recorded transfer.",
      idempotencyKey: "00000000-0000-4000-8000-000000000003",
    });

    expect(response.status).toBe(201);
    const reversalInsert = clientQuery.mock.calls.find(([sql]) => String(sql).includes('INSERT INTO "BankTransfer"'));
    expect(reversalInsert?.[0]).toContain('"vendorBankAccountId"');
    expect(reversalInsert?.[1][2]).toBe("vendor-bank-1");
  });
});
