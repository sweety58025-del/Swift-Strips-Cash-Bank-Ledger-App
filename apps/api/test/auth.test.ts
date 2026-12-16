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
    const clientQuery = vi.fn().mockResolvedValue({ rows: [], rowCount: 0 });
    const connect = vi.spyOn(pool, "connect").mockResolvedValue({
      query: clientQuery,
      release: vi.fn(),
    } as never);
    try {
      const first = await request(app).post("/auth/password-reset-request").send({ email: "unknown@example.test" });
      const second = await request(app).post("/auth/password-reset-request").send({ email: "someone@example.test" });

      expect(first.status).toBe(202);
      expect(first.body).toEqual({ accepted: true });
      expect(second.body).toEqual(first.body);
      expect(first.headers["cache-control"]).toContain("no-store");
      expect(connect).toHaveBeenCalledTimes(2);
      expect(clientQuery.mock.calls.filter(([sql]) => String(sql).includes('INSERT INTO "AuthPasswordResetRequest"'))).toHaveLength(2);
      expect(clientQuery.mock.calls.filter(([sql]) => sql === "COMMIT")).toHaveLength(2);
    } finally {
      connect.mockRestore();
    }
  });

  it("allows an authenticated user to change their password after verifying the current one", async () => {
    const oldHash = await bcrypt.hash("Current-Password-123", 4);
    const poolQuery = vi.spyOn(pool, "query").mockImplementation(async (sql: string) => {
      if (sql.includes('SELECT "id","email","passwordHash","active" FROM "User"')) {
        return { rows: [{ id: "test-owner", email: "owner@test.local", passwordHash: oldHash, active: true }], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    });
    const clientQuery = vi.fn(async (sql: string) => {
      if (sql.includes('UPDATE "User" SET "passwordHash"')) return { rows: [{ id: "test-owner" }], rowCount: 1 };
      return { rows: [], rowCount: 1 };
    });
    vi.spyOn(pool, "connect").mockResolvedValue({ query: clientQuery, release: vi.fn() } as never);
    try {
      const response = await request(app)
        .post("/auth/password/change")
        .set("x-test-role", "OWNER")
        .send({ currentPassword: "Current-Password-123", newPassword: "New-Strong-Password-456" });

      expect(response.status).toBe(200);
      expect(response.body).toEqual({ changed: true });
      expect(response.headers["cache-control"]).toContain("no-store");
      const update = clientQuery.mock.calls.find(([sql]) => sql.includes('UPDATE "User" SET "passwordHash"'));
      expect(await bcrypt.compare("New-Strong-Password-456", update?.[1][0])).toBe(true);
      const audit = clientQuery.mock.calls.find(([sql]) => sql.includes('INSERT INTO "AuditLog"'));
      expect(JSON.parse(String(audit?.[1][2]))).toEqual({ passwordChanged: true });
      expect(String(audit?.[1][2])).not.toContain("New-Strong-Password-456");
      expect(clientQuery.mock.calls.some(([sql]) => sql === "COMMIT")).toBe(true);
      expect(poolQuery.mock.calls.some(([sql]) => String(sql).includes('DELETE FROM "AuthLoginAttempt"'))).toBe(true);
    } finally {
      poolQuery.mockRestore();
    }
  });

  it("rejects password changes with an incorrect current password", async () => {
    const oldHash = await bcrypt.hash("Current-Password-123", 4);
    const poolQuery = vi.spyOn(pool, "query").mockImplementation(async (sql: string) => {
      if (sql.includes('SELECT "id","email","passwordHash","active" FROM "User"')) {
        return { rows: [{ id: "test-owner", email: "owner@test.local", passwordHash: oldHash, active: true }], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO "AuthLoginAttempt"')) return { rows: [{ failedAttempts: 1 }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    });
    try {
      const response = await request(app)
        .post("/auth/password/change")
        .set("x-test-role", "OWNER")
        .send({ currentPassword: "Wrong-Password-123", newPassword: "New-Strong-Password-456" });

      expect(response.status).toBe(401);
      expect(response.body).toMatchObject({ error: "Current password is incorrect", attemptsRemaining: 4 });
    } finally {
      poolQuery.mockRestore();
    }
  });

  it("restricts reset-request review to Owners", async () => {
    const response = await request(app)
      .get("/admin/password-reset-requests")
      .set("x-test-role", "CEO");
    expect(response.status).toBe(403);
  });
});
