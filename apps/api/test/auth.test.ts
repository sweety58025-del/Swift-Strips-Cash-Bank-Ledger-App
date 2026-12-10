import { describe, expect, it, vi } from "vitest";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import request from "supertest";
import { app, pool } from "../src/index";

const jwtSecret = process.env.JWT_ACCESS_SECRET ?? "development-access-secret-at-least-32";

describe("authentication flows", () => {
  it("does not accept a pre-authentication challenge as an access session", async () => {
    const challenge = jwt.sign(
      { id: "auth-test", role: "OWNER", email: "owner@test.local", scope: "auth_setup" },
      jwtSecret,
      { expiresIn: "10m" },
    );
    const response = await request(app).get("/dashboard/summary").set("Cookie", `access_token=${challenge}`);
    expect(response.status).toBe(401);
  });

  it("requires first-time users to configure TOTP before a session is issued", async () => {
    const query = vi.spyOn(pool, "query")
      .mockResolvedValueOnce({ rows: [], rowCount: 0 } as never)
      .mockResolvedValueOnce({
        rows: [{
          id: "auth-test",
          email: "owner@test.local",
          name: "Test Owner",
          role: "OWNER",
          passwordHash: await bcrypt.hash("test-password", 4),
          totpEnabled: false,
          totpSecret: null,
          active: true,
        }],
        rowCount: 1,
      } as never);
    try {
      const response = await request(app).post("/auth/login").send({
        email: "owner@test.local",
        password: "test-password",
      });

      expect(response.status).toBe(200);
      expect(response.body.requiresSetup).toBe(true);
      expect(response.headers["set-cookie"]).toBeUndefined();
      expect(jwt.decode(response.body.challenge)).toMatchObject({ scope: "auth_setup", role: "OWNER" });
    } finally {
      query.mockRestore();
    }
  });

  it("rejects invalid TOTP and recovery challenges before accessing user data", async () => {
    const totp = await request(app).post("/auth/totp").send({ challenge: "invalid", code: "123456" });
    const recovery = await request(app).post("/auth/recovery").send({ challenge: "invalid", code: "ABC12345" });
    const setup = await request(app).post("/auth/totp/setup").send({ challenge: "invalid" });

    expect(totp.status).toBe(401);
    expect(recovery.status).toBe(401);
    expect(setup.status).toBe(401);
  });

  it("returns server-owned lockout timing after five failed attempts", async () => {
    const query = vi.spyOn(pool, "query")
      .mockResolvedValueOnce({ rows: [], rowCount: 0 } as never)
      .mockResolvedValueOnce({ rows: [], rowCount: 0 } as never)
      .mockResolvedValueOnce({ rows: [{ failedAttempts: 5 }], rowCount: 1 } as never)
      .mockResolvedValueOnce({ rows: [], rowCount: 1 } as never)
      .mockResolvedValueOnce({ rows: [], rowCount: 1 } as never);
    try {
      const response = await request(app).post("/auth/login").send({
        email: "owner@example.test",
        password: "incorrect-password",
      });

      expect(response.status).toBe(429);
      expect(response.body.retryAfterSeconds).toBe(900);
    } finally {
      query.mockRestore();
    }
  });

  it("returns an enumeration-safe password reset acknowledgement", async () => {
    const query = vi.spyOn(pool, "query").mockResolvedValue({ rows: [], rowCount: 0 } as never);
    try {
      const first = await request(app).post("/auth/password-reset-request").send({ email: "unknown@example.test" });
      const second = await request(app).post("/auth/password-reset-request").send({ email: "someone@example.test" });

      expect(first.status).toBe(202);
      expect(first.body).toEqual({ accepted: true });
      expect(second.body).toEqual(first.body);
      expect(first.headers["cache-control"]).toContain("no-store");
      expect(query).toHaveBeenCalledTimes(2);
    } finally {
      query.mockRestore();
    }
  });

  it("restricts reset-request review to Owners", async () => {
    const response = await request(app)
      .get("/admin/password-reset-requests")
      .set("x-test-role", "CEO");
    expect(response.status).toBe(403);
  });
});
