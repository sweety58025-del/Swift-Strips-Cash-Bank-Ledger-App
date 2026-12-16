import { afterEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import bcrypt from "bcryptjs";
import { app, pool } from "../src/index";

const previousEncryptionKey = process.env.VENDOR_ACCOUNT_ENCRYPTION_KEY;
const previousHashSalt = process.env.VENDOR_ACCOUNT_HASH_SALT;
const clientQuery = vi.fn();

function shadowLedgerMock(
  sql: string,
  params: unknown[] = [],
  options: { custodyBalance?: string; poolBalance?: string; availableCash?: string } = {},
) {
  const custodyBalance = options.custodyBalance ?? "0";
  const poolBalance = options.poolBalance ?? "0";
  if (sql.includes('SELECT "id" FROM "CashLedgerAccount" WHERE "legacyCustodyId"=$1')) {
    return { rows: [{ id: `shadow-${params[0]}` }], rowCount: 1 };
  }
  if (sql.includes('SELECT "id","legacyCustodyId" FROM "CashLedgerAccount"') && sql.includes('"kind"=\'POOL\'')) {
    return { rows: [{ id: "shadow-pool", legacyCustodyId: "cash-pool" }], rowCount: 1 };
  }
  if (sql.includes('SELECT "id" FROM "CashLedgerAccount"') && sql.includes('"kind"=\'POOL\'')) {
    return { rows: [{ id: "shadow-pool" }], rowCount: 1 };
  }
  if (sql.includes('SELECT "id" FROM "CashLot"') && sql.includes('"sourceType"=\'RECEIPT\'')) {
    return { rows: [{ id: `lot-${params[0]}` }], rowCount: 1 };
  }
  if (sql.includes('FROM "CashLot" lot') && sql.includes('JOIN "MovementLot" allocation')) {
    return {
      rows: [{ id: "lot-opening", sourceDate: "2026-12-01", balance: options.availableCash ?? "50000" }],
      rowCount: 1,
    };
  }
  if (sql.includes('FROM "CashReceipt" receipt') && sql.includes('AS balance')) {
    return { rows: [{ balance: poolBalance }], rowCount: 1 };
  }
  if (sql.includes('FROM "CustodyEntry" WHERE "custodyId"=$1')) {
    return { rows: [{ balance: custodyBalance }], rowCount: 1 };
  }
  if (sql.includes('FROM "MovementLot" WHERE "accountId"=$1')) {
    return { rows: [{ balance: custodyBalance }], rowCount: 1 };
  }
  if (sql.includes('FROM "MovementLot" allocation WHERE allocation."accountId"=$1')) {
    return { rows: [{ balance: poolBalance }], rowCount: 1 };
  }
  return null;
}

afterEach(() => {
  vi.restoreAllMocks();
  clientQuery.mockReset();
  if (previousEncryptionKey === undefined) delete process.env.VENDOR_ACCOUNT_ENCRYPTION_KEY;
  else process.env.VENDOR_ACCOUNT_ENCRYPTION_KEY = previousEncryptionKey;
  if (previousHashSalt === undefined) delete process.env.VENDOR_ACCOUNT_HASH_SALT;
  else process.env.VENDOR_ACCOUNT_HASH_SALT = previousHashSalt;
});

function mockDatabase(options: { custodyBalance?: string; poolBalance?: string; availableCash?: string } = {}) {
  clientQuery.mockImplementation(async (sql: string, params: unknown[] = []) => {
    const shadowResult = shadowLedgerMock(sql, params, options);
    if (shadowResult) return shadowResult;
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
  it("adds vendor bank details after vendor creation without returning account numbers", async () => {
    process.env.VENDOR_ACCOUNT_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
    process.env.VENDOR_ACCOUNT_HASH_SALT = "test-hash-salt-long-enough";
    clientQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('SELECT "id" FROM "Vendor" WHERE')) {
        return { rows: [{ id: "vendor-1" }], rowCount: 1 };
      }
      if (sql.includes('SELECT "id","accountNoEncrypted"')) {
        return { rows: [], rowCount: 0 };
      }
      return { rows: [], rowCount: 0 };
    });
    vi.spyOn(pool, "connect").mockResolvedValue({ query: clientQuery, release: vi.fn() } as never);

    const response = await request(app).post("/vendors/vendor-1/bank-details").set("x-test-role", "OWNER").send({
      bankHolder: "Example Holder",
      bankName: "Example Bank",
      accountNo: "123456789012",
      ifsc: "ABCD0123456",
    });

    expect(response.status).toBe(200);
    expect(response.body.accountNoLast4).toBe("9012");
    expect(JSON.stringify(response.body)).not.toContain("123456789012");
    const accountInsert = clientQuery.mock.calls.find(([sql]) => String(sql).includes('INSERT INTO "VendorBankAccount"'));
    expect(accountInsert?.[1][5]).toBe("123456789012".slice(-4));
    expect(String(accountInsert?.[1][3])).toMatch(/^enc:v1:/);
    expect(clientQuery.mock.calls.some(([sql]) => String(sql).includes("UPDATE \"Vendor\" SET \"legalName\""))).toBe(true);
    expect(clientQuery.mock.calls.some(([sql]) => sql === "COMMIT")).toBe(true);
  });

  it("keeps the existing vendor account number when editing only bank details", async () => {
    clientQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('SELECT "id" FROM "Vendor" WHERE')) {
        return { rows: [{ id: "vendor-1" }], rowCount: 1 };
      }
      if (sql.includes('SELECT "id","accountNoEncrypted"')) {
        return {
          rows: [{ id: "vendor-bank-1", accountNoEncrypted: "enc:v1:existing", accountNoHash: "existing-hash", accountNoLast4: "9012" }],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 0 };
    });
    vi.spyOn(pool, "connect").mockResolvedValue({ query: clientQuery, release: vi.fn() } as never);

    const response = await request(app).post("/vendors/vendor-1/bank-details").set("x-test-role", "ACCOUNTS").send({
      bankHolder: "Updated Holder",
      bankName: "Updated Bank",
      ifsc: "ABCD0123456",
    });

    expect(response.status).toBe(200);
    expect(response.body.accountNoLast4).toBe("9012");
    const accountUpdate = clientQuery.mock.calls.find(([sql]) => String(sql).includes('UPDATE "VendorBankAccount" SET "bankName"'));
    expect(accountUpdate?.[1]).toContain("enc:v1:existing");
    expect(accountUpdate?.[1]).toContain("existing-hash");
    expect(accountUpdate?.[1]).toContain("9012");
    expect(clientQuery.mock.calls.some(([sql]) => String(sql).includes('SELECT "id" FROM "VendorBankAccount" WHERE "ifsc"'))).toBe(false);
  });

  it("records an exchange when neither bank account is configured", async () => {
    clientQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('SELECT v."status",account."id"')) {
        return { rows: [{ status: "ACTIVE", vendorBankAccountId: null }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    });
    vi.spyOn(pool, "connect").mockResolvedValue({ query: clientQuery, release: vi.fn() } as never);
    vi.spyOn(pool, "query").mockResolvedValue({ rows: [], rowCount: 0 } as never);

    const response = await request(app).post("/exchanges").set("x-test-role", "OWNER").send({
      vendorId: "vendor-1",
      date: "2026-12-10",
      amountPaise: 10000,
      utr: "UTR123456",
      purpose: "Supplies",
      idempotencyKey: "00000000-0000-4000-8000-000000000008",
    });

    expect(response.status).toBe(201);
    const transferInsert = clientQuery.mock.calls.find(([sql]) => String(sql).includes('INSERT INTO "BankTransfer"'));
    expect(transferInsert?.[1][2]).toBeNull();
    expect(transferInsert?.[1][3]).toBeNull();
    expect(clientQuery.mock.calls.some(([sql]) => sql === "COMMIT")).toBe(true);
  });

  it("records a transfer without company or vendor bank accounts", async () => {
    clientQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('SELECT v."status",account."id"')) {
        return { rows: [{ status: "ACTIVE", vendorBankAccountId: null }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    });
    vi.spyOn(pool, "connect").mockResolvedValue({ query: clientQuery, release: vi.fn() } as never);
    vi.spyOn(pool, "query").mockResolvedValue({ rows: [], rowCount: 0 } as never);

    const response = await request(app).post("/transfers").set("x-test-role", "ACCOUNTS").send({
      vendorId: "vendor-1",
      date: "2026-12-10",
      amountPaise: 10000,
      utr: "UTR123456",
      purpose: "Supplies",
      idempotencyKey: "00000000-0000-4000-8000-000000000010",
    });

    expect(response.status).toBe(201);
    const transferInsert = clientQuery.mock.calls.find(([sql]) => String(sql).includes('INSERT INTO "BankTransfer"'));
    expect(transferInsert?.[1][2]).toBeNull();
    expect(transferInsert?.[1][3]).toBeNull();
  });

  it("records a cash vendor payment in both ledgers transactionally", async () => {
    clientQuery.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const shadowResult = shadowLedgerMock(sql, params, {
        custodyBalance: "25000",
        poolBalance: "0",
        availableCash: "50000",
      });
      if (shadowResult) return shadowResult;
      if (sql.includes('SELECT "status","displayName" FROM "Vendor"')) {
        return { rows: [{ status: "ACTIVE" }], rowCount: 1 };
      }
      if (sql.includes('SUM(event."deltaPaise")')) {
        return { rows: [{ effectiveDate: "2026-12-01", deltaPaise: "50000" }], rowCount: 1 };
      }
      if (sql.includes('SELECT "id" FROM "CustodyAccount"')) {
        return { rows: [{ id: "office" }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    });
    vi.spyOn(pool, "connect").mockResolvedValue({ query: clientQuery, release: vi.fn() } as never);
    vi.spyOn(pool, "query").mockResolvedValue({ rows: [], rowCount: 0 } as never);

    const response = await request(app).post("/vendor-entries").set("x-test-role", "OWNER").send({
      vendorId: "vendor-1",
      kind: "CASH_PAYMENT",
      date: "2026-12-10",
      amountPaise: 25000,
      custodyId: "office",
      reference: "PAY-1",
      idempotencyKey: "00000000-0000-4000-8000-000000000004",
    });

    expect(response.status).toBe(201);
    const ledgerInsert = clientQuery.mock.calls.find(([sql]) => String(sql).includes('INSERT INTO "VendorLedgerEntry"'));
    const custodyInsert = clientQuery.mock.calls.find(([sql]) => String(sql).includes('INSERT INTO "CustodyEntry"'));
    expect(ledgerInsert?.[1]).toContain("CASH_PAYMENT");
    expect(custodyInsert?.[0]).toContain("'vendor-cash-payment'");
    expect(custodyInsert?.[1]).toContain("office");
    const shadowPayment = clientQuery.mock.calls.find(([sql]) => String(sql).includes('INSERT INTO "CashMovement"'));
    expect(shadowPayment?.[1]).toContain("PAYMENT");
    const paymentAllocation = clientQuery.mock.calls.find(([sql]) => String(sql).includes('INSERT INTO "MovementLot"'));
    expect(paymentAllocation?.[0]).toContain("'OUT'");
    expect(paymentAllocation?.[1][3]).toBe("25000");
    expect(clientQuery.mock.calls.some(([sql]) => String(sql).includes('FROM "CustodyEntry" WHERE "custodyId"=$1'))).toBe(true);
    expect(clientQuery.mock.calls.some(([sql]) => String(sql).includes('FROM "MovementLot" WHERE "accountId"=$1'))).toBe(true);
    expect(clientQuery.mock.calls.some(([sql]) => sql === "COMMIT")).toBe(true);
  });

  it("allocates split cash across the oldest unallocated receipts", async () => {
    clientQuery.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const shadowResult = shadowLedgerMock(sql, params, { poolBalance: "300" });
      if (shadowResult) return shadowResult;
      if (sql.includes('SELECT "id" FROM "CustodyAccount"')) {
        return { rows: [{ id: "office" }, { id: "home" }], rowCount: 2 };
      }
      if (sql.includes('SELECT r."id"')) {
        return {
          rows: [
            { id: "receipt-1", amountPaise: "1000", remaining: "1000" },
            { id: "receipt-2", amountPaise: "500", remaining: "500" },
          ],
          rowCount: 2,
        };
      }
      return { rows: [], rowCount: 0 };
    });
    vi.spyOn(pool, "connect").mockResolvedValue({ query: clientQuery, release: vi.fn() } as never);
    vi.spyOn(pool, "query").mockResolvedValue({ rows: [], rowCount: 0 } as never);

    const response = await request(app).post("/cash-pool/split").set("x-test-role", "OWNER").send({
      date: "2026-12-10",
      idempotencyKey: "00000000-0000-4000-8000-000000000005",
      allocations: [
        { custodyId: "office", amountPaise: 700 },
        { custodyId: "home", amountPaise: 500 },
      ],
    });

    expect(response.status).toBe(201);
    expect(response.body.allocatedPaise).toBe("1200");
    const distributions = clientQuery.mock.calls.filter(([sql]) => String(sql).includes('INSERT INTO "CashDistribution"'));
    expect(distributions.map(([, values]) => values[3])).toEqual(["700", "300", "200"]);
    expect(distributions.map(([, values]) => values[1])).toEqual(["receipt-1", "receipt-1", "receipt-2"]);
    const sourceLotAllocations = clientQuery.mock.calls
      .filter(([sql]) => String(sql).includes('INSERT INTO "MovementLot"'));
    expect(sourceLotAllocations).toHaveLength(3);
    expect(sourceLotAllocations.map(([sql]) => String(sql))).toEqual([
      expect.stringContaining("'OUT'"),
      expect.stringContaining("'OUT'"),
      expect.stringContaining("'OUT'"),
    ]);
    expect(sourceLotAllocations.map(([, values]) => values[3])).toEqual(["700", "300", "200"]);
    expect(clientQuery.mock.calls.some(([sql]) => sql === "COMMIT")).toBe(true);
  });

  it("lists user-management fields without returning secrets", async () => {
    const listQuery = vi.spyOn(pool, "query").mockResolvedValue({
      rows: [{ id: "user-1", email: "owner@example.test", name: "Owner", role: "OWNER", active: true, totpEnabled: true, createdAt: new Date("2026-01-01T00:00:00.000Z") }],
      rowCount: 1,
    } as never);

    const response = await request(app).get("/admin/users").set("x-test-role", "OWNER");

    expect(response.status).toBe(200);
    expect(response.headers["cache-control"]).toContain("no-store");
    expect(response.body.items[0]).toMatchObject({ email: "owner@example.test", role: "OWNER", active: true, totpEnabled: true });
    expect(String(listQuery.mock.calls[0][0])).not.toContain("passwordHash");
    expect(String(listQuery.mock.calls[0][0])).not.toContain("totpSecret");
  });

  it("creates a user with a hashed password and transactional audit", async () => {
    mockDatabase();

    const response = await request(app).post("/admin/users").set("x-test-role", "OWNER").send({
      email: "NEW.USER@example.test",
      name: "New User",
      role: "ACCOUNTS",
      password: "a-secure-generated-password",
    });

    expect(response.status).toBe(201);
    expect(response.body.totpRequired).toBe(true);
    const userInsert = clientQuery.mock.calls.find(([sql]) => String(sql).includes('INSERT INTO "User"'));
    expect(userInsert?.[1][1]).toBe("new.user@example.test");
    expect(await bcrypt.compare("a-secure-generated-password", userInsert?.[1][2])).toBe(true);
    const auditInsert = clientQuery.mock.calls.find(([sql]) => String(sql).includes('INSERT INTO "AuditLog"'));
    expect(auditInsert?.[1][2]).not.toContain("password");
    expect(clientQuery.mock.calls.some(([sql]) => sql === "COMMIT")).toBe(true);
  });

  it("allows an Owner to reset another active user's password", async () => {
    clientQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('SELECT "id","active" FROM "User"')) {
        return { rows: [{ id: "user-2", active: true }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    });
    vi.spyOn(pool, "connect").mockResolvedValue({ query: clientQuery, release: vi.fn() } as never);

    const response = await request(app)
      .post("/admin/users/user-2/password")
      .set("x-test-role", "OWNER")
      .send({ password: "Reset-Password-For-User-2" });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ reset: true, id: "user-2" });
    const update = clientQuery.mock.calls.find(([sql]) => String(sql).includes('UPDATE "User" SET "passwordHash"'));
    expect(await bcrypt.compare("Reset-Password-For-User-2", update?.[1][0])).toBe(true);
    const audit = clientQuery.mock.calls.find(([sql]) => String(sql).includes('INSERT INTO "AuditLog"'));
    expect(JSON.parse(String(audit?.[1][2]))).toEqual({ passwordReset: true });
    expect(String(audit?.[1][2])).not.toContain("Reset-Password-For-User-2");
    expect(clientQuery.mock.calls.some(([sql]) => sql === "COMMIT")).toBe(true);
  });

  it("does not allow Owner password reset to bypass self-service verification", async () => {
    const connect = vi.spyOn(pool, "connect");

    const response = await request(app)
      .post("/admin/users/test-owner/password")
      .set("x-test-role", "OWNER")
      .send({ password: "Reset-Password-For-Owner" });

    expect(response.status).toBe(409);
    expect(connect).not.toHaveBeenCalled();
  });

  it("refuses to remove the last active Owner", async () => {
    clientQuery.mockImplementation(async (sql: string) => {
      if (sql.includes(`WHERE "role"='OWNER' AND "active"=true`)) {
        return { rows: [{ id: "owner-1" }], rowCount: 1 };
      }
      if (sql.includes('SELECT "role","active" FROM "User"')) {
        return { rows: [{ role: "OWNER", active: true }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    });
    vi.spyOn(pool, "connect").mockResolvedValue({ query: clientQuery, release: vi.fn() } as never);

    const response = await request(app).patch("/admin/users/owner-1").set("x-test-role", "OWNER").send({ active: false });

    expect(response.status).toBe(409);
    expect(response.body.error).toContain("At least one active Owner");
    expect(clientQuery.mock.calls.some(([sql]) => String(sql).includes('UPDATE "User"'))).toBe(false);
    expect(clientQuery.mock.calls.some(([sql]) => sql === "ROLLBACK")).toBe(true);
  });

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

  it("creates a vendor with only a name and no bank account", async () => {
    mockDatabase();

    const response = await request(app).post("/vendors").set("x-test-role", "OWNER").send({
      name: "Name Only Supplier",
      idempotencyKey: "00000000-0000-4000-8000-000000000006",
    });

    expect(response.status).toBe(201);
    expect(response.body.maskedAccountNo).toBeNull();
    const vendorInsert = clientQuery.mock.calls.find(([sql]) => String(sql).includes('INSERT INTO "Vendor"'));
    expect(vendorInsert?.[1]).toEqual([expect.any(String), "Name Only Supplier", null, null, null, null, null]);
    expect(clientQuery.mock.calls.some(([sql]) => String(sql).includes('INSERT INTO "VendorBankAccount"'))).toBe(false);
  });

  it("lists custody ledger entries and excludes mirrored distribution entries from the feed", async () => {
    const listQuery = vi.spyOn(pool, "query").mockResolvedValue({
      rows: [{
        id: "dist-1",
        date: new Date("2026-12-10T00:00:00.000Z"),
        custodyId: "office",
        custodyName: "Office Cash Box",
        direction: "in",
        amountPaise: 25000n,
        reason: "distribution",
        reference: "receipt-1",
        handedTo: "Office Custodian",
        acknowledgement: "Received in full",
        state: "ACKNOWLEDGED",
        runningPaise: "25000",
      }],
      rowCount: 1,
    } as never);

    const response = await request(app)
      .get("/custody/entries?from=2026-12-01&to=2026-12-31")
      .set("x-test-role", "OWNER");

    expect(response.status).toBe(200);
    expect(response.body.items[0]).toMatchObject({
      id: "dist-1",
      custodyName: "Office Cash Box",
      amountPaise: "25000",
      state: "ACKNOWLEDGED",
    });
    expect(listQuery.mock.calls[0][1]).toEqual(["2026-12-01", "2026-12-31"]);
    expect(String(listQuery.mock.calls[0][0])).toContain('WHERE e."reason"<>\'distribution\'');
  });

  it("counts acknowledged distributions only once in custody balances", async () => {
    const balanceQuery = vi.spyOn(pool, "query").mockResolvedValue({
      rows: [{ id: "office", name: "Office Cash Box", balance: "25000" }],
      rowCount: 1,
    } as never);

    const response = await request(app).get("/custody").set("x-test-role", "OWNER");

    expect(response.status).toBe(200);
    expect(response.body.items[0].balancePaise).toBe("25000");
    const sql = String(balanceQuery.mock.calls[0][0]);
    expect(sql).toContain(`e."reason"<>'distribution'`);
    expect(sql).toContain('SUM(d."amountPaise")');
  });

  it("rejects invalid date ranges for custody ledger entries", async () => {
    const listQuery = vi.spyOn(pool, "query");

    const response = await request(app)
      .get("/custody/entries?from=2026-02-31&to=2026-03-01")
      .set("x-test-role", "OWNER");

    expect(response.status).toBe(400);
    expect(listQuery).not.toHaveBeenCalled();
  });

  it("acknowledges a custody distribution once and prevents duplicate ledger credits", async () => {
    let acknowledged = false;
    clientQuery.mockImplementation(async (sql: string, params: unknown[] = []) => {
      const shadowResult = shadowLedgerMock(sql, params, {
        custodyBalance: "25000",
        poolBalance: "-25000",
      });
      if (shadowResult) return shadowResult;
      if (sql.includes('SELECT "id","date","custodyId","acknowledged"')) {
        return { rows: [{ id: "distribution-1", date: new Date("2026-12-10T00:00:00.000Z"), custodyId: "office", acknowledged }], rowCount: 1 };
      }
      if (sql.includes('UPDATE "CashDistribution"')) {
        if (acknowledged) return { rows: [], rowCount: 0 };
        acknowledged = true;
        return { rows: [{ receiptId: "receipt-1", custodyId: "office", amountPaise: 25000n }], rowCount: 1 };
      }
      if (sql.includes('SELECT "id" FROM "CashDistribution"')) {
        return { rows: acknowledged ? [{ id: "distribution-1" }] : [], rowCount: acknowledged ? 1 : 0 };
      }
      if (sql.includes('FROM "CashMovement"') && sql.includes('"sourceType"=\'CASH_DISTRIBUTION\'')) {
        return { rows: [{ id: "movement-distribution-1", toAccountId: "shadow-office", amountPaise: "25000" }], rowCount: 1 };
      }
      if (sql.includes('FROM "MovementLot"') && sql.includes('"side"=\'OUT\'')) {
        return { rows: [{ lotId: "lot-receipt-1", amountPaise: "25000" }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    });
    vi.spyOn(pool, "connect").mockResolvedValue({ query: clientQuery, release: vi.fn() } as never);

    const first = await request(app)
      .post("/distributions/distribution-1/acknowledge")
      .set("x-test-role", "OWNER")
      .send({ acknowledgement: "Received in full" });
    const duplicate = await request(app)
      .post("/distributions/distribution-1/acknowledge")
      .set("x-test-role", "OWNER")
      .send({ acknowledgement: "Received again" });

    expect(first.status).toBe(200);
    expect(duplicate.status).toBe(409);
    expect(clientQuery.mock.calls.filter(([sql]) => String(sql).includes('INSERT INTO "CustodyEntry"'))).toHaveLength(1);
    expect(clientQuery.mock.calls.some(([sql]) => String(sql).includes('INSERT INTO "MovementLot"') && String(sql).includes("'IN'"))).toBe(true);
    expect(clientQuery.mock.calls.some(([sql]) => String(sql).includes('INSERT INTO "CashMovementEvent"'))).toBe(true);
    expect(clientQuery.mock.calls.filter(([sql]) => sql === "COMMIT")).toHaveLength(1);
    expect(clientQuery.mock.calls.filter(([sql]) => sql === "ROLLBACK")).toHaveLength(1);
  });

  it("creates transfer and receipt legs atomically as one exchange", async () => {
    mockDatabase({ custodyBalance: "5000", poolBalance: "0" });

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
    const movementLots = clientQuery.mock.calls.filter(([sql]) => String(sql).includes('INSERT INTO "MovementLot"'));
    expect(movementLots).toHaveLength(3);
    expect(movementLots.some(([sql]) => String(sql).includes("'OUT'"))).toBe(true);
    expect(movementLots.some(([sql]) => String(sql).includes("'IN'"))).toBe(true);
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

  it("allows a partly distributed exchange receipt on a separate date", async () => {
    mockDatabase({ custodyBalance: "4000", poolBalance: "1000" });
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
        date: "2026-12-11",
        receivedBy: "Accounts",
        idempotencyKey: "00000000-0000-4000-8000-000000000007",
        distributions: [{ custodyId: "office", amountPaise: 4000, handedTo: "Office Custodian" }],
      },
    });

    expect(response.status).toBe(201);
    const receiptInsert = clientQuery.mock.calls.find(([sql]) => String(sql).includes('INSERT INTO "CashReceipt"'));
    expect(receiptInsert?.[1][3]).toBe("2026-12-11");
    expect(receiptInsert?.[1][7]).toBe("PARTLY_DISTRIBUTED");
    const distributionInsert = clientQuery.mock.calls.find(([sql]) => String(sql).includes('INSERT INTO "CashDistribution"'));
    expect(distributionInsert?.[1][4]).toBe("2026-12-11");
    const movementLots = clientQuery.mock.calls.filter(([sql]) => String(sql).includes('INSERT INTO "MovementLot"'));
    expect(movementLots).toHaveLength(3);
    expect(movementLots.map(([, values]) => values[3])).toEqual(["5000", "4000", "4000"]);
    expect(clientQuery.mock.calls.some(([sql]) => sql === "COMMIT")).toBe(true);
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

  it("requests approval before posting transfer reversals", async () => {
    mockDatabase();

    const response = await request(app).post("/entries/transfer-1/reverse").set("x-test-role", "OWNER").send({
      entity: "BankTransfer",
      reason: "Correcting an incorrectly recorded transfer.",
      idempotencyKey: "00000000-0000-4000-8000-000000000003",
    });

    expect(response.status).toBe(202);
    expect(response.body.state).toBe("REQUESTED");
    expect(clientQuery.mock.calls.some(([sql]) => String(sql).includes('INSERT INTO "BankTransfer"'))).toBe(false);
  });
});
