import "dotenv/config";
import express, { NextFunction, Request, Response } from "express";
import cors from "cors";
import helmet from "helmet";
import cookieParser from "cookie-parser";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { generateSecret, generateURI, verify } from "otplib";
import pg from "pg";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { describeVendorBalance, distributionRemainder } from "./ledger";

const app = express();
const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL ?? "postgresql://swift:swift@localhost:5432/swift_ledger",
});
app.use(helmet());
app.use(cors({ origin: process.env.WEB_ORIGIN ?? "http://localhost:5173", credentials: true }));
app.use(express.json({ limit: "2mb" }));
app.use(cookieParser());

export type Role = "OWNER" | "CEO" | "ACCOUNTS";

declare global {
  namespace Express {
    interface Request {
      user?: { id: string; role: Role; email: string };
    }
  }
}

function signAccess(user: Express.Request["user"] & object) {
  return jwt.sign(user, process.env.JWT_ACCESS_SECRET ?? "development-access-secret-at-least-32", { expiresIn: "15m" });
}

function authenticate(req: Request, res: Response, next: NextFunction) {
  if (process.env.NODE_ENV === "test" && req.header("x-test-role")) {
    const role = req.header("x-test-role") as Role;
    if (!["OWNER", "CEO", "ACCOUNTS"].includes(role)) return res.status(403).json({ error: "Forbidden" });
    req.user = { id: `test-${role.toLowerCase()}`, role, email: `${role.toLowerCase()}@test.local` };
    return next();
  }
  const token = req.cookies?.access_token;
  if (!token) return res.status(401).json({ error: "Authentication required" });
  try {
    const payload = jwt.verify(token, process.env.JWT_ACCESS_SECRET ?? "development-access-secret-at-least-32") as Express.Request["user"];
    req.user = payload;
    next();
  } catch {
    res.status(401).json({ error: "Session expired" });
  }
}

function requireRole(...roles: Role[]) {
  return (req: Request, res: Response, next: NextFunction) => {
    authenticate(req, res, () => {
      if (!req.user || !roles.includes(req.user.role)) return res.status(403).json({ error: "Forbidden" });
      next();
    });
  };
}

async function audit(userId: string | undefined, action: string, entity: string, entityId: string | undefined, beforeJson: unknown = null, afterJson: unknown = null, ip?: string) {
  await pool.query(
    `INSERT INTO "AuditLog" ("id","userId","action","entity","entityId","beforeJson","afterJson","ip","timestamp")
     VALUES (gen_random_uuid()::text,$1,$2,$3,$4,$5,$6,$7,CURRENT_TIMESTAMP)`,
    [userId ?? null, action, entity, entityId ?? null, beforeJson ? JSON.stringify(beforeJson) : null, afterJson ? JSON.stringify(afterJson) : null, ip ?? null],
  );
}

app.get("/health", (_req, res) => res.json({ status: "ok", timestamp: new Date().toISOString() }));

app.post("/auth/login", async (req, res) => {
  const parsed = z.object({ email: z.string().email(), password: z.string().min(8) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json(parsed.error.flatten());
  const result = await pool.query(`SELECT "id","email","name","role","passwordHash","totpEnabled","totpSecret","active" FROM "User" WHERE "email"=$1`, [parsed.data.email.toLowerCase()]);
  const user = result.rows[0];
  if (!user?.active || !(await bcrypt.compare(parsed.data.password, user.passwordHash))) {
    await audit(undefined, "FAILED_LOGIN", "User", undefined, null, null, req.ip);
    return res.status(401).json({ error: "Invalid credentials" });
  }
  if (user.totpEnabled) return res.json({ requiresTotp: true, challenge: signAccess({ id: user.id, role: user.role, email: user.email }) });
  res.cookie("access_token", signAccess({ id: user.id, role: user.role, email: user.email }), { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "strict", maxAge: 15 * 60 * 1000 });
  await audit(user.id, "LOGIN", "User", user.id, null, null, req.ip);
  res.json({ authenticated: true, role: user.role, name: user.name });
});

app.post("/auth/totp", async (req, res) => {
  const parsed = z.object({ challenge: z.string(), code: z.string().regex(/^\d{6}$/) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json(parsed.error.flatten());
  let payload: any;
  try { payload = jwt.verify(parsed.data.challenge, process.env.JWT_ACCESS_SECRET ?? "development-access-secret-at-least-32"); }
  catch { return res.status(401).json({ error: "Invalid challenge" }); }
  const result = await pool.query(`SELECT "totpSecret","totpEnabled","active" FROM "User" WHERE "id"=$1`, [payload.id]);
  const user = result.rows[0];
  if (!user?.active || !user.totpEnabled) return res.status(401).json({ error: "Invalid TOTP code" });
  const resultTotp = await verify({ secret: user.totpSecret, token: parsed.data.code });
  if (!resultTotp.valid) return res.status(401).json({ error: "Invalid TOTP code" });
  res.cookie("access_token", signAccess({ id: payload.id, role: payload.role, email: payload.email }), { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "strict", maxAge: 15 * 60 * 1000 });
  await audit(payload.id, "TOTP_LOGIN", "User", payload.id, null, null, req.ip);
  res.json({ authenticated: true, role: payload.role });
});

app.post("/auth/totp/setup", requireRole("OWNER", "CEO", "ACCOUNTS"), async (req, res) => {
  const secret = generateSecret();
  const uri = generateURI({ issuer: "Swift Cash Ledger", label: req.user?.email ?? "user", secret });
  await pool.query(`UPDATE "User" SET "totpSecret"=$1,"totpEnabled"=false,"updatedAt"=CURRENT_TIMESTAMP WHERE "id"=$2`, [secret, req.user?.id]);
  await audit(req.user?.id, "TOTP_SETUP_STARTED", "User", req.user?.id);
  res.json({ secret, uri });
});

app.post("/auth/totp/enable", requireRole("OWNER", "CEO", "ACCOUNTS"), async (req, res) => {
  const parsed = z.object({ code: z.string().regex(/^\d{6}$/) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json(parsed.error.flatten());
  const result = await pool.query(`SELECT "totpSecret" FROM "User" WHERE "id"=$1`, [req.user?.id]);
  const secret = result.rows[0]?.totpSecret;
  if (!secret) return res.status(400).json({ error: "Start TOTP setup first" });
  const verified = await verify({ secret, token: parsed.data.code });
  if (!verified.valid) return res.status(400).json({ error: "Invalid TOTP code" });
  await pool.query(`UPDATE "User" SET "totpEnabled"=true,"updatedAt"=CURRENT_TIMESTAMP WHERE "id"=$1`, [req.user?.id]);
  await audit(req.user?.id, "TOTP_ENABLED", "User", req.user?.id);
  res.json({ enabled: true });
});

app.post("/admin/users", requireRole("OWNER"), async (req, res) => {
  const parsed = z.object({ email: z.string().email(), name: z.string().min(2), role: z.enum(["OWNER", "CEO", "ACCOUNTS"]), password: z.string().min(12) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json(parsed.error.flatten());
  const passwordHash = await bcrypt.hash(parsed.data.password, 12);
  const id = `user-${randomUUID()}`;
  try {
    await pool.query(`INSERT INTO "User" ("id","email","passwordHash","name","role","totpEnabled","active","createdAt","updatedAt") VALUES ($1,$2,$3,$4,$5,false,true,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
      [id, parsed.data.email.toLowerCase(), passwordHash, parsed.data.name, parsed.data.role]);
    await audit(req.user?.id, "CREATE_USER", "User", id, null, { email: parsed.data.email, role: parsed.data.role, name: parsed.data.name });
    res.status(201).json({ id, totpRequired: true });
  } catch (error: any) {
    res.status(409).json({ error: "Email already exists" });
  }
});

app.patch("/admin/users/:id", requireRole("OWNER"), async (req, res) => {
  const parsed = z.object({ role: z.enum(["OWNER", "CEO", "ACCOUNTS"]).optional(), active: z.boolean().optional() }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json(parsed.error.flatten());
  const entryId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const before = (await pool.query(`SELECT "role","active" FROM "User" WHERE "id"=$1`, [entryId])).rows[0];
  if (!before) return res.status(404).json({ error: "User not found" });
  await pool.query(`UPDATE "User" SET "role"=COALESCE($1,"role"),"active"=COALESCE($2,"active"),"updatedAt"=CURRENT_TIMESTAMP WHERE "id"=$3`,
    [parsed.data.role ?? null, parsed.data.active ?? null, entryId]);
  await audit(req.user?.id, "UPDATE_USER", "User", entryId, before, parsed.data);
  res.json({ id: entryId, updated: true });
});

app.post("/auth/logout", (_req, res) => {
  res.clearCookie("access_token");
  res.json({ authenticated: false });
});

app.get("/auth/me", requireRole("OWNER", "CEO", "ACCOUNTS"), async (req, res) => {
  const result = await pool.query(`SELECT "id","email","name","role","totpEnabled" FROM "User" WHERE "id"=$1 AND "active"=true`, [req.user?.id]);
  if (!result.rowCount) return res.status(401).json({ error: "User is inactive" });
  res.json(result.rows[0]);
});

app.get("/dashboard/summary", requireRole("OWNER", "CEO", "ACCOUNTS"), async (_req, res) => {
  const vendorResult = await pool.query(`
    SELECT v."id",v."name",
      COALESCE((SELECT SUM(r."amountPaise") FROM "CashReceipt" r WHERE r."vendorId"=v."id" AND r."state"!='REVERSED' AND r."isReversal"=false),0)
      - COALESCE((SELECT SUM(t."amountPaise") FROM "BankTransfer" t WHERE t."vendorId"=v."id" AND t."state"!='REVERSED' AND t."isReversal"=false),0) AS net,
      CASE WHEN
        COALESCE((SELECT SUM(r."amountPaise") FROM "CashReceipt" r WHERE r."vendorId"=v."id" AND r."state"!='REVERSED' AND r."isReversal"=false),0)
        - COALESCE((SELECT SUM(t."amountPaise") FROM "BankTransfer" t WHERE t."vendorId"=v."id" AND t."state"!='REVERSED' AND t."isReversal"=false),0) < 0
      THEN COALESCE((SELECT FLOOR(EXTRACT(EPOCH FROM (CURRENT_TIMESTAMP-MIN(t."date")))/86400)::integer FROM "BankTransfer" t WHERE t."vendorId"=v."id" AND t."state"!='REVERSED' AND t."isReversal"=false),0)
      WHEN
        COALESCE((SELECT SUM(r."amountPaise") FROM "CashReceipt" r WHERE r."vendorId"=v."id" AND r."state"!='REVERSED' AND r."isReversal"=false),0)
        - COALESCE((SELECT SUM(t."amountPaise") FROM "BankTransfer" t WHERE t."vendorId"=v."id" AND t."state"!='REVERSED' AND t."isReversal"=false),0) > 0
      THEN COALESCE((SELECT FLOOR(EXTRACT(EPOCH FROM (CURRENT_TIMESTAMP-MIN(r."date")))/86400)::integer FROM "CashReceipt" r WHERE r."vendorId"=v."id" AND r."state"!='REVERSED' AND r."isReversal"=false),0)
      ELSE 0 END AS "pendingDays"
    FROM "Vendor" v
  `);
  const positions = vendorResult.rows.map((row) => {
    const net = BigInt(row.net);
    const pendingDays = Number(row.pendingDays ?? 0);
    return { id: row.id, name: row.name, netPaise: net.toString(), label: describeVendorBalance(net), pendingDays };
  });
  const custodyResult = await pool.query(`
    SELECT c."id",c."name",
      COALESCE((SELECT SUM(e."amountPaise") FILTER (WHERE e."direction"='in') FROM "CustodyEntry" e WHERE e."custodyId"=c."id"),0)
      - COALESCE((SELECT SUM(e."amountPaise") FILTER (WHERE e."direction"='out') FROM "CustodyEntry" e WHERE e."custodyId"=c."id"),0)
      + COALESCE((SELECT SUM(d."amountPaise") FROM "CashDistribution" d WHERE d."custodyId"=c."id" AND d."acknowledged"=true),0) AS balance
    FROM "CustodyAccount" c
  `);
  const custody = new Map(custodyResult.rows.map((row) => [row.name, BigInt(row.balance)]));
  const transferMonths = (await pool.query(`
    SELECT date_trunc('month',"date") AS month, SUM("amountPaise") AS amount
    FROM "BankTransfer" WHERE "isReversal"=false AND "state"!='REVERSED'
      AND "date" >= date_trunc('month',CURRENT_DATE) - INTERVAL '5 months'
    GROUP BY 1
  `)).rows;
  const receiptMonths = (await pool.query(`
    SELECT date_trunc('month',"date") AS month, SUM("amountPaise") AS amount
    FROM "CashReceipt" WHERE "isReversal"=false AND "state"!='REVERSED'
      AND "date" >= date_trunc('month',CURRENT_DATE) - INTERVAL '5 months'
    GROUP BY 1
  `)).rows;
  const trendByMonth = new Map<string, { transfersPaise: bigint; receiptsPaise: bigint }>();
  for (const row of transferMonths) {
    const key = new Date(row.month).toISOString().slice(0, 7);
    trendByMonth.set(key, { transfersPaise: BigInt(row.amount), receiptsPaise: 0n });
  }
  for (const row of receiptMonths) {
    const key = new Date(row.month).toISOString().slice(0, 7);
    const value = trendByMonth.get(key) ?? { transfersPaise: 0n, receiptsPaise: 0n };
    value.receiptsPaise = BigInt(row.amount);
    trendByMonth.set(key, value);
  }
  const trends = Array.from({ length: 6 }, (_, index) => {
    const month = new Date();
    month.setDate(1);
    month.setMonth(month.getMonth() - (5 - index));
    const key = month.toISOString().slice(0, 7);
    const value = trendByMonth.get(key) ?? { transfersPaise: 0n, receiptsPaise: 0n };
    return {
      month: key,
      transfersPaise: value.transfersPaise.toString(),
      receiptsPaise: value.receiptsPaise.toString(),
    };
  });
  const recentExchanges = (await pool.query(`
    SELECT "id","date","vendorId","vendorName","type","amountPaise","state","reference" FROM (
      SELECT t."id",t."date",v."id" AS "vendorId",v."name" AS "vendorName",'Transfer' AS "type",t."amountPaise",t."state"::text AS "state",t."utr" AS "reference"
      FROM "BankTransfer" t JOIN "Vendor" v ON v."id"=t."vendorId" WHERE t."isReversal"=false
      UNION ALL
      SELECT r."id",r."date",v."id" AS "vendorId",v."name" AS "vendorName",'Receipt' AS "type",r."amountPaise",r."state"::text AS "state",r."receivedBy" AS "reference"
      FROM "CashReceipt" r JOIN "Vendor" v ON v."id"=r."vendorId" WHERE r."isReversal"=false
    ) entries ORDER BY "date" DESC LIMIT 8
  `)).rows.map((row) => ({ ...row, amountPaise: BigInt(row.amountPaise).toString() }));
  const receiptTotal = BigInt((await pool.query(`SELECT COALESCE(SUM("amountPaise"),0) AS total FROM "CashReceipt" WHERE "state"!='REVERSED' AND "isReversal"=false`)).rows[0].total);
  const distributionTotal = BigInt((await pool.query(`SELECT COALESCE(SUM("amountPaise"),0) AS total FROM "CashDistribution"`)).rows[0].total);
  const vendorsOweUs = positions.reduce((sum, item) => sum + (BigInt(item.netPaise) < 0n ? BigInt(item.netPaise) * -1n : 0n), 0n);
  const weOweVendors = positions.reduce((sum, item) => sum + (BigInt(item.netPaise) > 0n ? BigInt(item.netPaise) : 0n), 0n);
  const count = BigInt((await pool.query(`SELECT (SELECT COUNT(*) FROM "BankTransfer" WHERE "isReversal"=false) + (SELECT COUNT(*) FROM "CashReceipt" WHERE "isReversal"=false) AS count`)).rows[0].count);
  const undistributed = BigInt((await pool.query(`SELECT COALESCE(COUNT(*),0) AS count FROM "CashReceipt" r WHERE r."state"!='FULLY_DISTRIBUTED' AND r."state"!='REVERSED' AND r."amountPaise" > COALESCE((SELECT SUM(d."amountPaise") FROM "CashDistribution" d WHERE d."receiptId"=r."id"),0)`)).rows[0].count);
  const openApprovals = BigInt((await pool.query(`SELECT COALESCE(COUNT(*),0) AS count FROM "Reversal" WHERE "state"='REQUESTED'`)).rows[0].count);
  const disputed = BigInt((await pool.query(`SELECT COALESCE(COUNT(*),0) AS count FROM "Vendor" WHERE "status"='DISPUTED'`)).rows[0].count);
  const missingProofs = BigInt((await pool.query(`SELECT COUNT(*) AS count FROM "BankTransfer" WHERE "isReversal"=false AND "state"!='REVERSED' AND "amountPaise">1000000 AND "proofUrl" IS NULL`)).rows[0].count);
  const backdatedEntries = BigInt((await pool.query(`SELECT (SELECT COUNT(*) FROM "BankTransfer" WHERE "date"::date < CURRENT_DATE AND "isReversal"=false) + (SELECT COUNT(*) FROM "CashReceipt" WHERE "date"::date < CURRENT_DATE AND "isReversal"=false) AS count`)).rows[0].count);
  const dayNotClosed = BigInt((await pool.query(`SELECT CASE WHEN EXISTS(SELECT 1 FROM "DayClose" WHERE "date"::date=CURRENT_DATE AND "status"='APPROVED') THEN 0 ELSE 1 END AS count`)).rows[0].count);
  const activity = (await pool.query(`SELECT "id","action","entity","entityId","timestamp" FROM "AuditLog" ORDER BY "timestamp" DESC LIMIT 8`)).rows;
  const oldestPendingDays = positions.reduce((oldest, vendor) => Math.max(oldest, vendor.pendingDays), 0);
  res.json({
    asOf: new Date().toISOString(),
    vendorsOweUsPaise: vendorsOweUs.toString(),
    weOweVendorsPaise: weOweVendors.toString(),
    officePaise: (custody.get("Office Cash Box") ?? 0n).toString(),
    homePaise: (custody.get("Home Custody") ?? 0n).toString(),
    unallocatedPaise: (receiptTotal - distributionTotal).toString(),
    exchangesThisMonth: count.toString(),
    vendorPositions: positions,
    needsAttention: { undistributedReceipts: undistributed.toString(), openApprovals: openApprovals.toString(), disputedVendors: disputed.toString(), missingProofs: missingProofs.toString(), backdatedEntries: backdatedEntries.toString(), dayNotClosed: dayNotClosed.toString() },
    oldestPendingBalanceDays: oldestPendingDays,
    recentActivity: activity,
    trends,
    cashDestinations: custodyResult.rows.map((row) => ({ name: row.name, balancePaise: BigInt(row.balance).toString() })),
    recentExchanges,
  });
});

app.get("/vendors", requireRole("OWNER", "CEO", "ACCOUNTS"), async (req, res) => {
  const search = String(req.query.search ?? "").trim();
  const result = await pool.query(`
    SELECT v."id",v."name",v."phone",v."status",v."accountNoLast4",balance.net,
      CASE WHEN balance.net < 0 THEN COALESCE((SELECT FLOOR(EXTRACT(EPOCH FROM (CURRENT_TIMESTAMP-MIN(t."date")))/86400)::integer FROM "BankTransfer" t WHERE t."vendorId"=v."id" AND t."state"!='REVERSED' AND t."isReversal"=false),0)
        WHEN balance.net > 0 THEN COALESCE((SELECT FLOOR(EXTRACT(EPOCH FROM (CURRENT_TIMESTAMP-MIN(r."date")))/86400)::integer FROM "CashReceipt" r WHERE r."vendorId"=v."id" AND r."state"!='REVERSED' AND r."isReversal"=false),0)
        ELSE 0 END AS "pendingDays"
    FROM "Vendor" v
    CROSS JOIN LATERAL (
      SELECT COALESCE((SELECT SUM(r."amountPaise") FROM "CashReceipt" r WHERE r."vendorId"=v."id" AND r."state"!='REVERSED' AND r."isReversal"=false),0)
        - COALESCE((SELECT SUM(t."amountPaise") FROM "BankTransfer" t WHERE t."vendorId"=v."id" AND t."state"!='REVERSED' AND t."isReversal"=false),0) AS net
    ) balance
    WHERE $1='' OR v."name" ILIKE '%'||$1||'%' OR v."phone" ILIKE '%'||$1||'%'
    ORDER BY v."name"
  `, [search]);
  res.json({ items: result.rows.map((row) => ({ ...row, pendingDays: Number(row.pendingDays ?? 0), netPaise: BigInt(row.net).toString(), statusText: describeVendorBalance(BigInt(row.net)) })) });
});

app.get("/bank-accounts", requireRole("OWNER", "CEO", "ACCOUNTS"), async (_req, res) => {
  const result = await pool.query(`SELECT "id","name","bankName",RIGHT("accountNo",4) AS "accountNoLast4" FROM "BankAccount" WHERE "active"=true ORDER BY "name"`);
  res.json({ items: result.rows });
});

app.post("/vendors", requireRole("OWNER", "ACCOUNTS"), async (req, res) => {
  const parsed = z.object({ name: z.string().min(2), phone: z.string().min(10), bankHolder: z.string().min(2), bankName: z.string().min(2), accountNo: z.string().min(6), ifsc: z.string().regex(/^[A-Z]{4}0[A-Z0-9]{6}$/), gstinPan: z.string().optional(), notes: z.string().optional(), idempotencyKey: z.string().uuid() }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json(parsed.error.flatten());
  const data = parsed.data;
  try {
    const existing = await pool.query(`SELECT "id" FROM "Vendor" WHERE "phone"=$1 OR "accountNoEncrypted"=$2`, [data.phone, data.accountNo]);
    if (existing.rowCount) return res.status(409).json({ error: "Duplicate phone or account number" });
    const id = `vendor-${randomUUID()}`;
    await pool.query(`INSERT INTO "Vendor" ("id","name","phone","bankHolder","bankName","accountNoEncrypted","accountNoLast4","ifsc","gstinPan","notes","createdAt","updatedAt") VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
      [id, data.name, data.phone, data.bankHolder, data.bankName, data.accountNo, data.accountNo.slice(-4), data.ifsc, data.gstinPan ?? null, data.notes ?? null]);
    await audit(req.user?.id, "CREATE_VENDOR", "Vendor", id, null, data);
    res.status(201).json({ id, maskedAccountNo: `••••${data.accountNo.slice(-4)}` });
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

app.get("/vendors/:id/ledger", requireRole("OWNER", "CEO", "ACCOUNTS"), async (req, res) => {
  const vendor = (await pool.query(`SELECT "id","name","status","accountNoLast4","phone","bankName","ifsc" FROM "Vendor" WHERE "id"=$1`, [req.params.id])).rows[0];
  if (!vendor) return res.status(404).json({ error: "Vendor not found" });
  const transfers = await pool.query(`SELECT "id","date","amountPaise","utr","purpose","state","isReversal","reversesId","createdAt" FROM "BankTransfer" WHERE "vendorId"=$1 ORDER BY "date","createdAt"`, [req.params.id]);
  const receipts = await pool.query(`SELECT "id","date","amountPaise","receivedBy","purpose","state","isReversal","reversesId","createdAt" FROM "CashReceipt" WHERE "vendorId"=$1 ORDER BY "date","createdAt"`, [req.params.id]);
  const lines = [
    ...transfers.rows.map((row: any) => ({ ...row, amountPaise: BigInt(row.amountPaise).toString(), type: "TRANSFER" })),
    ...receipts.rows.map((row: any) => ({ ...row, amountPaise: BigInt(row.amountPaise).toString(), type: "RECEIPT" })),
  ].sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());
  let running = 0n;
  const ledger = lines.map((line) => {
    if (!line.isReversal && line.state !== "REVERSED") running += line.type === "TRANSFER" ? -BigInt(line.amountPaise) : BigInt(line.amountPaise);
    return { ...line, runningPaise: running.toString(), statusText: describeVendorBalance(running) };
  });
  res.json({ vendor: { ...vendor, statusText: describeVendorBalance(running) }, lines: ledger, runningPaise: running.toString() });
});

const transferSchema = z.object({ vendorId: z.string(), date: z.string(), amountPaise: z.number().int().positive(), utr: z.string().min(6), bankAccountId: z.string(), purpose: z.string().min(1), invoiceNo: z.string().optional(), idempotencyKey: z.string().uuid() });
app.post("/transfers", requireRole("OWNER", "ACCOUNTS"), async (req, res) => {
  const parsed = transferSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json(parsed.error.flatten());
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const duplicate = await client.query(`SELECT "id" FROM "BankTransfer" WHERE "bankAccountId"=$1 AND "utr"=$2`, [parsed.data.bankAccountId, parsed.data.utr]);
    if (duplicate.rowCount) throw new Error("Duplicate UTR for this bank account");
    const vendor = await client.query(`SELECT "status" FROM "Vendor" WHERE "id"=$1`, [parsed.data.vendorId]);
    if (!vendor.rowCount) throw new Error("Vendor not found");
    if (vendor.rows[0].status === "DISPUTED" || vendor.rows[0].status === "BLOCKED") throw new Error("Vendor is disputed or blocked");
    const id = `transfer-${randomUUID()}`;
    await client.query(`INSERT INTO "BankTransfer" ("id","vendorId","bankAccountId","userId","date","amountPaise","utr","purpose","invoiceNo","state","idempotencyKey","createdAt","updatedAt") VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'POSTED',$10,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
      [id, parsed.data.vendorId, parsed.data.bankAccountId, req.user?.id ?? "seed-owner", parsed.data.date, parsed.data.amountPaise, parsed.data.utr, parsed.data.purpose, parsed.data.invoiceNo ?? null, parsed.data.idempotencyKey]);
    await client.query("COMMIT");
    await audit(req.user?.id, "CREATE_TRANSFER", "BankTransfer", id, null, parsed.data, req.ip);
    res.status(201).json({ id });
  } catch (error: any) {
    await client.query("ROLLBACK");
    res.status(error.message.includes("Duplicate") ? 409 : 400).json({ error: error.message });
  } finally { client.release(); }
});

const receiptSchema = z.object({ vendorId: z.string(), date: z.string(), amountPaise: z.number().int().positive(), receivedBy: z.string().min(1), purpose: z.string().min(1), idempotencyKey: z.string().uuid(), distributions: z.array(z.object({ custodyId: z.string(), amountPaise: z.number().int().positive(), handedTo: z.string().min(1) })).optional() });
app.post("/receipts", requireRole("OWNER", "ACCOUNTS"), async (req, res) => {
  const parsed = receiptSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json(parsed.error.flatten());
  if (parsed.data.distributions) {
    try { distributionRemainder(parsed.data.amountPaise, parsed.data.distributions.map((item) => item.amountPaise)); }
    catch (error) { return res.status(400).json({ error: (error as Error).message }); }
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const status = parsed.data.distributions?.length && distributionRemainder(parsed.data.amountPaise, parsed.data.distributions.map((d) => d.amountPaise)) === 0n ? "FULLY_DISTRIBUTED" : "PARTLY_DISTRIBUTED";
    const id = `receipt-${randomUUID()}`;
    await client.query(`INSERT INTO "CashReceipt" ("id","vendorId","userId","date","amountPaise","receivedBy","purpose","state","idempotencyKey","createdAt","updatedAt") VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
      [id, parsed.data.vendorId, req.user?.id ?? "seed-owner", parsed.data.date, parsed.data.amountPaise, parsed.data.receivedBy, parsed.data.purpose, status, parsed.data.idempotencyKey]);
    for (const distribution of parsed.data.distributions ?? []) {
      await client.query(`INSERT INTO "CashDistribution" ("id","receiptId","custodyId","amountPaise","date","handedTo","acknowledged","state","idempotencyKey","createdAt","updatedAt") VALUES ($1,$2,$3,$4,$5,$6,false,'PENDING_ACKNOWLEDGEMENT',$7,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
        [`dist-${randomUUID()}`, id, distribution.custodyId, distribution.amountPaise, parsed.data.date, distribution.handedTo, randomUUID()]);
    }
    await client.query("COMMIT");
    await audit(req.user?.id, "CREATE_RECEIPT", "CashReceipt", id, null, parsed.data, req.ip);
    res.status(201).json({ id });
  } catch (error: any) {
    await client.query("ROLLBACK");
    res.status(400).json({ error: error.message });
  } finally { client.release(); }
});

app.post("/distributions/:id/acknowledge", requireRole("OWNER", "ACCOUNTS"), async (req, res) => {
  const entryId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const ack = z.object({ acknowledgement: z.string().min(2) }).safeParse(req.body);
  if (!ack.success) return res.status(400).json(ack.error.flatten());
  const result = await pool.query(`UPDATE "CashDistribution" SET "acknowledged"=true,"acknowledgement"=$1,"state"='ACKNOWLEDGED',"updatedAt"=CURRENT_TIMESTAMP WHERE "id"=$2 RETURNING "receiptId","custodyId","amountPaise"`,
    [ack.data.acknowledgement, entryId]);
  if (!result.rowCount) return res.status(404).json({ error: "Distribution not found" });
  await pool.query(`INSERT INTO "CustodyEntry" ("id","custodyId","direction","amountPaise","reason","linkedRecord","createdAt","updatedAt") VALUES ($1,$2,'in',$3,'distribution',$4,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
    [`entry-${randomUUID()}`, result.rows[0].custodyId, result.rows[0].amountPaise, result.rows[0].receiptId]);
  await audit(req.user?.id, "ACKNOWLEDGE_DISTRIBUTION", "CashDistribution", entryId, null, ack.data);
  res.json({ acknowledged: true, id: entryId });
});

app.post("/entries/:id/reverse", requireRole("OWNER", "ACCOUNTS"), async (req, res) => {
  const parsed = z.object({ entity: z.enum(["BankTransfer", "CashReceipt"]), reason: z.string().min(20), idempotencyKey: z.string().uuid() }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json(parsed.error.flatten());
  const entryId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const table = parsed.data.entity === "BankTransfer" ? "BankTransfer" : "CashReceipt";
  if (req.user?.role === "ACCOUNTS") {
    await pool.query(`INSERT INTO "Reversal" ("id","requesterId","reason","state","entityType","entityId","createdAt","updatedAt") VALUES ($1,$2,$3,'REQUESTED',$4,$5,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`, [`reversal-${randomUUID()}`, req.user.id, parsed.data.reason, table, entryId]);
    await audit(req.user.id, "REQUEST_REVERSAL", table, entryId, null, { reason: parsed.data.reason });
    return res.status(202).json({ state: "REQUESTED" });
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const original = (await client.query(`SELECT * FROM "${table}" WHERE "id"=$1`, [entryId])).rows[0];
    if (!original) throw new Error("Original entry not found");
    if (original.isReversal || original.state === "REVERSED") throw new Error("Entry is already reversed");
    const offsetId = `${table === "BankTransfer" ? "transfer" : "receipt"}-reverse-${randomUUID()}`;
    if (table === "BankTransfer") {
      await client.query(`INSERT INTO "BankTransfer" ("id","vendorId","bankAccountId","userId","date","amountPaise","utr","purpose","remarks","state","isReversal","reversesId","idempotencyKey","createdAt","updatedAt") VALUES ($1,$2,$3,$4,$5,$6,$7,'Reversal',$8,'REVERSED',true,$9,$10,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
        [offsetId, original.vendorId, original.bankAccountId, req.user?.id ?? "seed-owner", original.date, original.amountPaise, `REV-${original.utr}`, parsed.data.reason, entryId, parsed.data.idempotencyKey]);
    } else {
      await client.query(`INSERT INTO "CashReceipt" ("id","vendorId","userId","date","amountPaise","receivedBy","purpose","remarks","state","isReversal","reversesId","idempotencyKey","createdAt","updatedAt") VALUES ($1,$2,$3,$4,$5,$6,'Reversal',$7,'REVERSED',true,$8,$9,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
        [offsetId, original.vendorId, req.user?.id ?? "seed-owner", original.date, original.amountPaise, original.receivedBy, parsed.data.reason, entryId, parsed.data.idempotencyKey]);
    }
    await client.query(`UPDATE "${table}" SET "state"='REVERSED',"updatedAt"=CURRENT_TIMESTAMP WHERE "id"=$1`, [entryId]);
    await client.query(`INSERT INTO "Reversal" ("id","requesterId","reason","state","entityType","entityId","createdAt","updatedAt") VALUES ($1,$2,$3,'APPROVED',$4,$5,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`, [`reversal-${randomUUID()}`, req.user?.id ?? "seed-owner", parsed.data.reason, table, entryId]);
    await client.query("COMMIT");
    await audit(req.user?.id, "REVERSE_ENTRY", table, entryId, original, { offsetId, reason: parsed.data.reason }, req.ip);
    res.status(201).json({ originalId: entryId, offsetId, state: "REVERSED" });
  } catch (error: any) {
    await client.query("ROLLBACK");
    res.status(400).json({ error: error.message });
  } finally { client.release(); }
});

app.get("/custody", requireRole("OWNER", "CEO", "ACCOUNTS"), async (_req, res) => {
  const result = await pool.query(`
    SELECT c."id",c."name",
      COALESCE((SELECT SUM(e."amountPaise") FILTER (WHERE e."direction"='in') FROM "CustodyEntry" e WHERE e."custodyId"=c."id"),0)
      - COALESCE((SELECT SUM(e."amountPaise") FILTER (WHERE e."direction"='out') FROM "CustodyEntry" e WHERE e."custodyId"=c."id"),0)
      + COALESCE((SELECT SUM(d."amountPaise") FROM "CashDistribution" d WHERE d."custodyId"=c."id" AND d."acknowledged"=true),0) AS balance
    FROM "CustodyAccount" c ORDER BY c."name"
  `);
  res.json({ items: result.rows.map((row) => ({ ...row, balancePaise: BigInt(row.balance).toString() })) });
});

app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  console.error(err);
  res.status(500).json({ error: "Internal server error" });
});

const port = Number(process.env.PORT ?? 3001);
if (require.main === module) app.listen(port, () => console.log(`Swift Ledger API listening on ${port}`));

export { app, pool };
