import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Express } from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

describe("single-service web hosting", () => {
  let app: Express;
  let webDistDir: string;
  const previousWebDistDir = process.env.WEB_DIST_DIR;

  beforeAll(async () => {
    webDistDir = mkdtempSync(join(tmpdir(), "swift-ledger-web-"));
    writeFileSync(join(webDistDir, "index.html"), "<!doctype html><title>Ledger UI</title>");
    process.env.WEB_DIST_DIR = webDistDir;
    vi.resetModules();
    ({ app } = await import("../src/index"));
  });

  afterAll(() => {
    if (previousWebDistDir === undefined) delete process.env.WEB_DIST_DIR;
    else process.env.WEB_DIST_DIR = previousWebDistDir;
    rmSync(webDistDir, { recursive: true, force: true });
  });

  it("serves the SPA for its root and deep links", async () => {
    const root = await request(app).get("/");
    const deepLink = await request(app).get("/styleguide");

    expect(root.status).toBe(200);
    expect(root.text).toContain("Ledger UI");
    expect(deepLink.status).toBe(200);
    expect(deepLink.text).toContain("Ledger UI");
  });

  it("routes /api health requests to the API, not the SPA fallback", async () => {
    const response = await request(app).get("/api/health");

    expect(response.status).toBe(200);
    expect(response.body.status).toBe("ok");
  });

  it("does not return the SPA for unknown API paths", async () => {
    const response = await request(app).get("/api/not-a-route");

    expect(response.status).toBe(404);
    expect(response.body.error).toBe("Not found");
  });
});
