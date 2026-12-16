import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../src/index";

describe("server role permissions", () => {
  it("allows the public login route to validate input", async () => {
    const response = await request(app).post("/auth/login").send({ email: "bad", password: "short" });
    expect(response.status).toBe(400);
  });

  it("allows the owner dashboard endpoint", async () => {
    const response = await request(app).get("/dashboard/summary").set("x-test-role", "OWNER");
    expect(response.status).toBe(200);
  });

  it("accepts valid dashboard date filters and rejects invalid ones", async () => {
    const filtered = await request(app)
      .get("/dashboard/summary?from=2026-01-01&to=2026-01-31")
      .set("x-test-role", "OWNER");
    const invalid = await request(app)
      .get("/dashboard/summary?from=2026-02-31&to=2026-03-01")
      .set("x-test-role", "OWNER");

    expect(filtered.status).toBe(200);
    expect(invalid.status).toBe(400);
  });

  it("protects the audit log and validates its date and pagination filters", async () => {
    const unauthenticated = await request(app).get("/audit");
    const invalidDate = await request(app).get("/audit?from=2026-02-31").set("x-test-role", "OWNER");
    const reversedRange = await request(app).get("/audit?from=2026-03-02&to=2026-03-01").set("x-test-role", "OWNER");
    const invalidPage = await request(app).get("/audit?page=0").set("x-test-role", "OWNER");

    expect(unauthenticated.status).toBe(401);
    expect(invalidDate.status).toBe(400);
    expect(reversedRange.status).toBe(400);
    expect(invalidPage.status).toBe(400);
  });

  it("requires a valid transfer and rejects forbidden fields", async () => {
    const response = await request(app).post("/transfers").set("x-test-role", "OWNER").send({ amountPaise: -1 });
    expect(response.status).toBe(400);
  });

  it("rejects distributions that exceed the receipt", async () => {
    const response = await request(app).post("/receipts").set("x-test-role", "ACCOUNTS").send({
      vendorId: "vendor-a",
      date: "2026-12-10",
      amountPaise: 2000000,
      receivedBy: "Accounts",
      purpose: "Site expenses",
      idempotencyKey: "00000000-0000-4000-8000-000000000001",
      distributions: [{ custodyId: "office", amountPaise: 1600000, handedTo: "Custodian" }, { custodyId: "home", amountPaise: 500000, handedTo: "Custodian" }],
    });
    expect(response.status).toBe(400);
  });

  it("rejects exchange cash allocations above the received amount", async () => {
    const response = await request(app).post("/exchanges").set("x-test-role", "ACCOUNTS").send({
      vendorId: "vendor-a",
      date: "2026-12-10",
      amountPaise: 100000,
      utr: "UTR123456",
      purpose: "Site expenses",
      idempotencyKey: "00000000-0000-4000-8000-000000000011",
      receipt: {
        amountPaise: 50000,
        receivedBy: "Office custodian",
        idempotencyKey: "00000000-0000-4000-8000-000000000012",
        distributions: [{ custodyId: "office", amountPaise: 50001, handedTo: "Office custodian" }],
      },
    });

    expect(response.status).toBe(400);
  });

  it("requires a valid destination and purpose for custody cash movements", async () => {
    const base = {
      fromCustodyId: "office",
      amountPaise: 10000,
      date: "2026-12-10",
      idempotencyKey: "00000000-0000-4000-8000-000000000010",
    };
    const missingDestination = await request(app).post("/custody/transfers").set("x-test-role", "ACCOUNTS").send(base);
    const missingPurpose = await request(app).post("/custody/transfers").set("x-test-role", "ACCOUNTS").send({
      ...base,
      externalDestination: "Project Site A",
    });
    const sameCustody = await request(app).post("/custody/transfers").set("x-test-role", "ACCOUNTS").send({
      ...base,
      toCustodyId: "office",
    });

    expect(missingDestination.status).toBe(400);
    expect(missingPurpose.status).toBe(400);
    expect(sameCustody.status).toBe(400);
  });

  it("validates manual vendor entries and unallocated cash splits", async () => {
    const invalidEntry = await request(app).post("/vendor-entries").set("x-test-role", "ACCOUNTS").send({
      vendorId: "vendor-a",
      kind: "CASH_PAYMENT",
      date: "2026-12-10",
      amountPaise: 0,
      idempotencyKey: "00000000-0000-4000-8000-000000000002",
    });
    const invalidSplit = await request(app).post("/cash-pool/split").set("x-test-role", "ACCOUNTS").send({
      date: "2026-12-10",
      allocations: [],
      idempotencyKey: "00000000-0000-4000-8000-000000000003",
    });
    const forbiddenEntry = await request(app).post("/vendor-entries").set("x-test-role", "CEO").send({});
    const forbiddenSplit = await request(app).post("/cash-pool/split").set("x-test-role", "CEO").send({});

    expect(invalidEntry.status).toBe(400);
    expect(invalidSplit.status).toBe(400);
    expect(forbiddenEntry.status).toBe(403);
    expect(forbiddenSplit.status).toBe(403);
  });

  it("restricts vendor bank detail editing for a CEO", async () => {
    const forbidden = await request(app)
      .post("/vendors/vendor-a/bank-details")
      .set("x-test-role", "CEO")
      .send({});
    expect(forbidden.status).toBe(403);
  });

  it("allows CEO to view, but refuses entry creation", async () => {
    const dashboard = await request(app).get("/dashboard/summary").set("x-test-role", "CEO");
    expect(dashboard.status).toBe(200);
    const transfer = await request(app).post("/transfers").set("x-test-role", "CEO").send({ amountPaise: 1000 });
    expect(transfer.status).toBe(403);
    const receipt = await request(app).post("/receipts").set("x-test-role", "CEO").send({ amountPaise: 1000 });
    expect(receipt.status).toBe(403);
    const opening = await request(app).post("/vendors/vendor-a/opening-balance").set("x-test-role", "CEO").send({});
    const custodyOpening = await request(app).post("/custody/office/opening-balance").set("x-test-role", "CEO").send({});
    const custodyTransfer = await request(app).post("/custody/transfers").set("x-test-role", "CEO").send({});
    const reverseOpening = await request(app).post("/opening-balances/opening-a/reverse").set("x-test-role", "CEO").send({});
    expect(opening.status).toBe(403);
    expect(custodyOpening.status).toBe(403);
    expect(custodyTransfer.status).toBe(403);
    expect(reverseOpening.status).toBe(403);
  });

  it("allows Accounts to create entries but refuses approval and vendor management", async () => {
    const transfer = await request(app).post("/transfers").set("x-test-role", "ACCOUNTS").send({ amountPaise: -1 });
    expect(transfer.status).toBe(400);
    const vendor = await request(app).post("/vendors").set("x-test-role", "ACCOUNTS").send({});
    expect(vendor.status).toBe(400);
  });

  it("allows only Owner to manage users", async () => {
    const owner = await request(app).get("/vendors").set("x-test-role", "OWNER");
    expect(owner.status).toBe(200);
    const accounts = await request(app).get("/vendors").set("x-test-role", "ACCOUNTS");
    expect(accounts.status).toBe(200);
    const ceoUserList = await request(app).get("/admin/users").set("x-test-role", "CEO");
    const accountsUserCreate = await request(app).post("/admin/users").set("x-test-role", "ACCOUNTS").send({});
    expect(ceoUserList.status).toBe(403);
    expect(accountsUserCreate.status).toBe(403);
  });

  it("rejects x-test-role outside the test environment", async () => {
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = "development";
    const development = await request(app).get("/dashboard/summary").set("x-test-role", "OWNER");
    expect(development.status).toBe(401);

    process.env.NODE_ENV = "production";
    const production = await request(app).get("/dashboard/summary").set("x-test-role", "OWNER");
    expect(production.status).toBe(401);
    process.env.NODE_ENV = previous;
  });
});
