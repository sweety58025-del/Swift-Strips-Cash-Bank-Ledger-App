import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../src/index";

describe("server role permissions", () => {
  it("allows the public login route to validate input", async () => {
    const response = await request(app).post("/auth/login").send({ email: "bad", password: "short" });
    expect(response.status).toBe(400);
  });

  it("allows the owner dashboard endpoint", async () => {
    const response = await request(app).get("/dashboard/summary");
    expect(response.status).toBe(200);
  });

  it("requires a valid transfer and rejects forbidden fields", async () => {
    const response = await request(app).post("/transfers").send({ amountPaise: -1 });
    expect(response.status).toBe(400);
  });

  it("rejects distributions that exceed the receipt", async () => {
    const response = await request(app).post("/receipts").send({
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
});
