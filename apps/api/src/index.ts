import "dotenv/config";
import express, { NextFunction, Request, Response } from "express";
import cors from "cors";
import helmet from "helmet";
import cookieParser from "cookie-parser";
import bcrypt from "bcryptjs";
import multer from "multer";
import ExcelJS from "exceljs";
import jwt, { JsonWebTokenError } from "jsonwebtoken";
import { generateSecret, generateURI, verify } from "otplib";
import pg from "pg";
import { z } from "zod";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, rm } from "node:fs/promises";
import { resolve } from "node:path";
import QRCode from "qrcode";
import { describeVendorBalance, distributionRemainder, openingSignedPaise } from "./ledger";
import { encryptVendorAccountNo, hashVendorAccountNo } from "./vendor-account-security";
import { registerLedgerWorkflowRoutes } from "./ledger-workflows";

const app = express();
const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL ?? "postgresql://swift:swift@localhost:5432/swift_ledger",
  options: "-c timezone=UTC",
});
const webDistDir = process.env.WEB_DIST_DIR
  ?? (process.env.NODE_ENV === "production" ? resolve(__dirname, "../../web/dist") : undefined);
const proofStorageDir = resolve(process.env.PROOF_STORAGE_DIR?.trim() || resolve(__dirname, "../private-proofs"));
const proofMimeTypes = new Set(["application/pdf", "image/png", "image/jpeg"]);
const proofEntityTables = {
  BANK_TRANSFER: "BankTransfer",
  CASH_RECEIPT: "CashReceipt",
  VENDOR_LEDGER_ENTRY: "VendorLedgerEntry",
  BANK_ENTRY: "BankEntry",
  CASH_MOVEMENT: "CashMovement",
} as const;
const proofUpload = multer({
  storage: multer.diskStorage({
    destination(_req, _file, callback) {
      mkdir(proofStorageDir, { recursive: true })
        .then(() => callback(null, proofStorageDir))
        .catch((error: Error) => callback(error, proofStorageDir));
    },
    filename(_req, _file, callback) {
      callback(null, randomUUID());
    },
  }),
  limits: { fileSize: 10 * 1024 * 1024, files: 1, fields: 3, parts: 4, fieldSize: 2048 },
  fileFilter(_req, file, callback) {
    if (!proofMimeTypes.has(file.mimetype)) return callback(new Error("Only PDF, PNG, and JPEG proof files are accepted."));
    callback(null, true);
  },
});
const dummyPasswordHash = bcrypt.hashSync(randomBytes(32).toString("hex"), 12);
app.use(helmet());
app.use(cors({ origin: process.env.WEB_ORIGIN ?? "http://localhost:5173", credentials: true }));
app.use(express.json({ limit: "2mb" }));
app.use(cookieParser());
app.use((req, res, next) => {
  if (!webDistDir) return next();
  if (req.url === "/api" || req.url.startsWith("/api/") || req.url.startsWith("/api?")) {
    res.locals.apiRequest = true;
    req.url = req.url.slice(4) || "/";
    if (req.url.startsWith("?")) req.url = `/${req.url}`;
  }
  next();
});
app.use("/auth", (_req, res, next) => {
  res.setHeader("Cache-Control", "no-store, max-age=0");
  res.setHeader("Pragma", "no-cache");
  next();
});

export type Role = "OWNER" | "CEO" | "ACCOUNTS";

declare global {
  namespace Express {
    interface Request {
      user?: { id: string; role: Role; email: string };
    }
  }
}

function signAccess(user: Express.Request["user"] & object) {
  return jwt.sign({ ...user, tokenType: "access" }, process.env.JWT_ACCESS_SECRET ?? "development-access-secret-at-least-32", { expiresIn: "15m" });
}

type AuthChallenge = { id: string; role: Role; email: string; scope: "auth_totp" | "auth_setup" };

function signChallenge(user: Express.Request["user"] & object, scope: AuthChallenge["scope"]) {
  return jwt.sign({ ...user, scope }, process.env.JWT_ACCESS_SECRET ?? "development-access-secret-at-least-32", { expiresIn: "10m" });
}

function verifyChallenge(token: string, scope: AuthChallenge["scope"]): AuthChallenge | null {
  try {
    const payload = jwt.verify(token, process.env.JWT_ACCESS_SECRET ?? "development-access-secret-at-least-32") as AuthChallenge;
    if (payload.scope !== scope || !payload.id || !payload.email || !["OWNER", "CEO", "ACCOUNTS"].includes(payload.role)) return null;
    return payload;
  } catch {
    return null;
  }
}

function issueSession(res: Response, user: Express.Request["user"] & object) {
  res.cookie("access_token", signAccess(user), { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "strict", maxAge: 15 * 60 * 1000 });
}

function loginAttemptKey(email: string, ip: string | undefined) {
  return createHmac("sha256", process.env.JWT_ACCESS_SECRET ?? "development-access-secret-at-least-32").update(`${email.toLowerCase()}\0${ip ?? "unknown"}`).digest("hex");
}

async function retryAfter(key: string) {
  const result = await pool.query(`SELECT "lockedUntil" FROM "AuthLoginAttempt" WHERE "key"=$1`, [key]);
  const lockedUntil = result.rows[0]?.lockedUntil as Date | undefined;
  return lockedUntil && lockedUntil.getTime() > Date.now() ? Math.ceil((lockedUntil.getTime() - Date.now()) / 1000) : 0;
}

async function recordAuthFailure(key: string) {
  const result = await pool.query(
    `INSERT INTO "AuthLoginAttempt" ("key","failedAttempts","lockedUntil","updatedAt")
     VALUES ($1,1,NULL,CURRENT_TIMESTAMP)
     ON CONFLICT ("key") DO UPDATE SET "failedAttempts"="AuthLoginAttempt"."failedAttempts"+1,"updatedAt"=CURRENT_TIMESTAMP
     RETURNING "failedAttempts"`,
    [key],
  );
  const failedAttempts = Number(result.rows[0].failedAttempts);
  if (failedAttempts >= 5) {
    await pool.query(`UPDATE "AuthLoginAttempt" SET "lockedUntil"=CURRENT_TIMESTAMP + INTERVAL '15 minutes',"updatedAt"=CURRENT_TIMESTAMP WHERE "key"=$1`, [key]);
    return { retryAfterSeconds: 15 * 60, attemptsRemaining: 0 };
  }
  return { retryAfterSeconds: 0, attemptsRemaining: 5 - failedAttempts };
}

async function clearAuthFailures(key: string) {
  await pool.query(`DELETE FROM "AuthLoginAttempt" WHERE "key"=$1`, [key]);
}

function recoveryCodeHash(userId: string, code: string) {
  return createHmac("sha256", process.env.JWT_ACCESS_SECRET ?? "development-access-secret-at-least-32").update(`${userId}:${code.toUpperCase()}`).digest("hex");
}

function makeRecoveryCodes() {
  return Array.from({ length: 10 }, () => randomBytes(6).toString("base64url").slice(0, 8).toUpperCase());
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
    const payload = jwt.verify(token, process.env.JWT_ACCESS_SECRET ?? "development-access-secret-at-least-32") as Express.Request["user"] & { tokenType?: string; scope?: string };
    if (payload.scope || (payload.tokenType && payload.tokenType !== "access")) return res.status(401).json({ error: "Session expired" });
    req.user = { id: payload.id, role: payload.role, email: payload.email };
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

function receiveProofFile(req: Request, res: Response, next: NextFunction) {
  proofUpload.single("file")(req, res, (error) => {
    if (!error) return next();
    if (error instanceof multer.MulterError && error.code === "LIMIT_FILE_SIZE") {
      return res.status(413).json({ error: "Proof files must be 10 MiB or smaller." });
    }
    return res.status(400).json({ error: error.message || "Unable to receive proof file." });
  });
}

async function removeStagedProof(filePath: string | undefined) {
  if (!filePath) return;
  try {
    await rm(filePath, { force: true });
  } catch (error) {
    console.error("Unable to remove staged proof file", error);
  }
}

async function inspectProofFile(filePath: string) {
  const contents = await readFile(filePath);
  let mimeType: string | undefined;
  if (contents.subarray(0, 5).toString("ascii") === "%PDF-") mimeType = "application/pdf";
  else if (contents.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) mimeType = "image/png";
  else if (contents[0] === 0xff && contents[1] === 0xd8 && contents[2] === 0xff) mimeType = "image/jpeg";
  if (!mimeType) throw new Error("The uploaded file does not have a supported PDF, PNG, or JPEG signature.");
  return { contents, mimeType, sha256: createHash("sha256").update(contents).digest("hex") };
}

function csvCell(value: unknown) {
  const text = String(value ?? "");
  const spreadsheetSafe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return `"${spreadsheetSafe.replaceAll('"', '""')}"`;
}

async function sendTabularReport(
  res: Response,
  filename: string,
  format: "csv" | "xlsx",
  headers: string[],
  rows: Array<Array<string | number>>,
) {
  if (format === "csv") {
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}.csv"`);
    return res.send([headers, ...rows].map((row) => row.map(csvCell).join(",")).join("\r\n"));
  }
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet("Report");
  sheet.addRow(headers);
  for (const row of rows) sheet.addRow(row.map((value) => String(value)));
  sheet.getRow(1).font = { bold: true };
  sheet.views = [{ state: "frozen", ySplit: 1 }];
  const buffer = await workbook.xlsx.writeBuffer();
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", `attachment; filename="${filename}.xlsx"`);
  return res.send(Buffer.from(buffer));
}

async function audit(userId: string | undefined, action: string, entity: string, entityId: string | undefined, beforeJson: unknown = null, afterJson: unknown = null, ip?: string, client?: pg.PoolClient) {
  const db = client ?? pool;
  await db.query(
    `INSERT INTO "AuditLog" ("id","userId","action","entity","entityId","beforeJson","afterJson","ip","timestamp")
     VALUES (gen_random_uuid()::text,$1,$2,$3,$4,$5,$6,$7,CURRENT_TIMESTAMP)`,
    [userId ?? null, action, entity, entityId ?? null, beforeJson == null ? null : JSON.stringify(beforeJson), afterJson == null ? null : JSON.stringify(afterJson), ip ?? null],
  );
}

function openingSchema() {
  return z.object({
    direction: z.enum(["TO_TAKE", "TO_PAY"]),
    amountPaise: z.number().int().nonnegative(),
    asOfDate: z.string().refine(isValidDateInput, "Invalid as-of date"),
    note: z.string().trim().optional(),
  }).refine((opening) => opening.asOfDate <= businessDateNow(), "Opening balance cannot be future dated");
}

class MoneyConflictError extends Error {
  constructor(message: string, readonly details?: Record<string, unknown>) {
    super(message);
  }
}

function isMoneyConflict(error: unknown): error is MoneyConflictError {
  return error instanceof MoneyConflictError;
}

function businessDateNow() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((value) => value.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

function businessDateFrom(value: string | Date) {
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}/.test(value)) return value.slice(0, 10);
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(value));
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((item) => item.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

function normalizeUtr(utr: string) {
  return utr.replace(/\s+/g, "").toUpperCase();
}

async function assertDayOpen(client: pg.PoolClient, date: string) {
  await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`day-close:${date}`]);
  const result = await client.query(
    `SELECT 1 FROM "DayClose" WHERE ("date" AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata')::date=$1::date AND "status"='APPROVED' LIMIT 1`,
    [date],
  );
  if (result.rowCount) throw new MoneyConflictError("Cannot post a money event on an approved closed day");
}

async function lockCustodyAccounts(client: pg.PoolClient, custodyIds: string[]) {
  for (const custodyId of [...new Set(custodyIds)].sort()) {
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`custody-account:${custodyId}`]);
  }
}

async function assertCustodyBalanceAfterOutflow(
  client: pg.PoolClient,
  custodyId: string,
  effectiveDate: string,
  amountPaise: bigint,
): Promise<bigint> {
  const result = await client.query(`
    SELECT event."effectiveDate",SUM(event."deltaPaise") AS "deltaPaise"
    FROM (
      SELECT ("date" AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata')::date AS "effectiveDate",
        CASE WHEN "direction"='in' THEN "amountPaise" ELSE -"amountPaise" END AS "deltaPaise"
      FROM "CustodyEntry"
      WHERE "custodyId"=$1 AND "reason"<>'distribution'
      UNION ALL
      SELECT ("date" AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata')::date,
        "amountPaise"
      FROM "CashDistribution"
      WHERE "custodyId"=$1 AND "acknowledged"=true
      UNION ALL
      SELECT reversal."date",-reversal."amountPaise"
      FROM "CashDistributionReversal" reversal
      JOIN "CashDistribution" distribution ON distribution."id"=reversal."distributionId"
      WHERE distribution."custodyId"=$1 AND distribution."acknowledged"=true
    ) event
    GROUP BY event."effectiveDate"
    ORDER BY event."effectiveDate"
  `, [custodyId]);
  let running = 0n;
  let proposedOutflowApplied = false;
  let balanceBeforeOutflow = 0n;
  for (const row of result.rows) {
    const eventDate = businessDateFrom(row.effectiveDate);
    if (!proposedOutflowApplied && eventDate > effectiveDate) {
      balanceBeforeOutflow = running;
      running -= amountPaise;
      proposedOutflowApplied = true;
      if (running < 0n) throw new MoneyConflictError(`Cash balance would be negative on ${effectiveDate}`);
    }
    running += BigInt(row.deltaPaise);
    if (!proposedOutflowApplied && eventDate === effectiveDate) {
      balanceBeforeOutflow = running;
      running -= amountPaise;
      proposedOutflowApplied = true;
    }
    if (running < 0n) throw new MoneyConflictError(`Cash balance would be negative on ${eventDate}`);
  }
  if (!proposedOutflowApplied) {
    balanceBeforeOutflow = running;
    running -= amountPaise;
    if (running < 0n) throw new MoneyConflictError(`Cash balance would be negative on ${effectiveDate}`);
  }
  return balanceBeforeOutflow;
}

type CashLotAllocation = { lotId: string; amountPaise: bigint };

async function shadowAccountForCustody(client: pg.PoolClient, custodyId: string): Promise<string> {
  const result = await client.query(
    `SELECT "id" FROM "CashLedgerAccount" WHERE "legacyCustodyId"=$1 AND "active"=true`,
    [custodyId],
  );
  if (!result.rowCount) throw new Error(`Cash ledger mapping is missing for custody account ${custodyId}`);
  return result.rows[0].id;
}

async function shadowPoolAccount(client: pg.PoolClient): Promise<string> {
  const result = await client.query(`SELECT "id" FROM "CashLedgerAccount" WHERE "kind"='POOL' AND "active"=true`);
  if (result.rowCount !== 1) throw new Error(`Expected one active Cash Pool ledger; found ${result.rowCount}`);
  return result.rows[0].id;
}

async function shadowReceiptLot(client: pg.PoolClient, receiptId: string): Promise<string> {
  const result = await client.query(
    `SELECT "id" FROM "CashLot" WHERE "sourceType"='RECEIPT' AND "sourceId"=$1`,
    [receiptId],
  );
  if (!result.rowCount) throw new Error(`Cash receipt ${receiptId} has no source lot; run the cash-ledger catch-up before enabling writes`);
  return result.rows[0].id;
}

async function createCashLot(
  client: pg.PoolClient,
  lot: {
    id: string;
    sourceType: string;
    sourceId: string;
    sourceDate: string;
    amountPaise: bigint;
    attributionState: string;
    vendorId?: string | null;
    createdById?: string | null;
  },
) {
  if (lot.amountPaise <= 0n) throw new Error("Cash lot amount must be positive");
  await client.query(`
    INSERT INTO "CashLot" (
      "id","sourceType","sourceId","sourceDate","originalAmountPaise","attributionState",
      "vendorId","createdById","createdAt"
    ) VALUES ($1,$2,$3,$4::date,$5,$6,$7,$8,CURRENT_TIMESTAMP)
  `, [
    lot.id, lot.sourceType, lot.sourceId, lot.sourceDate, lot.amountPaise.toString(),
    lot.attributionState, lot.vendorId ?? null, lot.createdById ?? null,
  ]);
}

async function allocateCashLots(
  client: pg.PoolClient,
  accountId: string,
  effectiveDate: string,
  amountPaise: bigint,
): Promise<CashLotAllocation[]> {
  const rows = await client.query(`
    SELECT lot."id",
      lot."sourceDate"::date::text AS "sourceDate",
      lot."createdAt",
      COALESCE(SUM(CASE WHEN allocation."side"='IN' THEN allocation."amountPaise" ELSE -allocation."amountPaise" END),0) AS balance
    FROM "CashLot" lot
    JOIN "MovementLot" allocation ON allocation."lotId"=lot."id" AND allocation."accountId"=$1
    JOIN "CashMovement" movement ON movement."id"=allocation."movementId"
    WHERE movement."effectiveDate"<=$2::date
    GROUP BY lot."id"
    HAVING SUM(CASE WHEN allocation."side"='IN' THEN allocation."amountPaise" ELSE -allocation."amountPaise" END)>0
    ORDER BY lot."sourceDate",lot."createdAt",lot."id"
  `, [accountId, effectiveDate]);
  const allocations: CashLotAllocation[] = [];
  let remaining = amountPaise;
  for (const row of rows.rows) {
    if (row.sourceDate > effectiveDate) continue;
    const balance = BigInt(row.balance);
    const used = balance < remaining ? balance : remaining;
    if (used > 0n) allocations.push({ lotId: row.id, amountPaise: used });
    remaining -= used;
    if (remaining === 0n) break;
  }
  if (remaining > 0n) throw new MoneyConflictError(`Cash lots are insufficient by ${remaining} paise`);
  return allocations;
}

async function postCashMovement(
  client: pg.PoolClient,
  movement: {
    id: string;
    type: string;
    effectiveDate: string;
    fromAccountId?: string | null;
    toAccountId?: string | null;
    vendorId?: string | null;
    partyId?: string | null;
    sourceType?: string | null;
    sourceId?: string | null;
    amountPaise: bigint;
    vendorDeltaPaise?: bigint;
    purpose?: string | null;
    counterpartySnapshot?: string | null;
    userId?: string | null;
    idempotencyKey: string;
    reversesId?: string | null;
    out?: CashLotAllocation[];
    incoming?: CashLotAllocation[];
    eventState?: string;
    eventReason?: string | null;
  },
) {
  const out = movement.out ?? [];
  const incoming = movement.incoming ?? [];
  const outTotal = out.reduce((sum, allocation) => sum + allocation.amountPaise, 0n);
  const inTotal = incoming.reduce((sum, allocation) => sum + allocation.amountPaise, 0n);
  if (movement.fromAccountId && outTotal !== movement.amountPaise) {
    throw new Error("Cash movement source allocations do not equal its amount");
  }
  if (movement.toAccountId && movement.eventState !== "IN_TRANSIT" && inTotal !== movement.amountPaise) {
    throw new Error("Cash movement destination allocations do not equal its amount");
  }
  await client.query(`
    INSERT INTO "CashMovement" (
      "id","type","effectiveDate","fromAccountId","toAccountId","vendorId","sourceType","sourceId",
      "amountPaise","vendorDeltaPaise","purpose","counterpartySnapshot","partyId","userId","idempotencyKey",
      "reversesId","createdAt"
    ) VALUES ($1,$2,$3::date,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,CURRENT_TIMESTAMP)
  `, [
    movement.id, movement.type, movement.effectiveDate, movement.fromAccountId ?? null,
    movement.toAccountId ?? null, movement.vendorId ?? null, movement.sourceType ?? null,
    movement.sourceId ?? null, movement.amountPaise.toString(),
    (movement.vendorDeltaPaise ?? 0n).toString(), movement.purpose ?? null,
    movement.counterpartySnapshot ?? null, movement.partyId ?? null, movement.userId ?? null,
    movement.idempotencyKey, movement.reversesId ?? null,
  ]);
  for (const allocation of out) {
    if (!movement.fromAccountId) throw new Error("Cash movement has source lots without a source account");
    await client.query(`
      INSERT INTO "MovementLot" ("movementId","lotId","accountId","side","amountPaise")
      VALUES ($1,$2,$3,'OUT',$4)
    `, [movement.id, allocation.lotId, movement.fromAccountId, allocation.amountPaise.toString()]);
  }
  for (const allocation of incoming) {
    if (!movement.toAccountId) throw new Error("Cash movement has destination lots without a destination account");
    await client.query(`
      INSERT INTO "MovementLot" ("movementId","lotId","accountId","side","amountPaise")
      VALUES ($1,$2,$3,'IN',$4)
    `, [movement.id, allocation.lotId, movement.toAccountId, allocation.amountPaise.toString()]);
  }
  if (movement.eventState) {
    await client.query(`
      INSERT INTO "CashMovementEvent" ("id","movementId","state","actorId","reason","createdAt")
      VALUES ($1,$2,$3,$4,$5,clock_timestamp())
    `, [
      `${movement.id}:event`, movement.id, movement.eventState,
      movement.userId ?? null, movement.eventReason ?? null,
    ]);
  }
}

async function assertCashLedgerBalancesMatchLegacy(client: pg.PoolClient, custodyIds: string[]) {
  for (const custodyId of [...new Set(custodyIds)].sort()) {
    const accountId = await shadowAccountForCustody(client, custodyId);
    const legacy = await client.query(`
      SELECT COALESCE((
        SELECT SUM(CASE WHEN "direction"='in' THEN "amountPaise" ELSE -"amountPaise" END)
        FROM "CustodyEntry" WHERE "custodyId"=$1 AND "reason"<>'distribution'
      ),0)
      + COALESCE((
        SELECT SUM("amountPaise") FROM "CashDistribution"
        WHERE "custodyId"=$1 AND "acknowledged"=true
      ),0)
      - COALESCE((
        SELECT SUM(reversal."amountPaise") FROM "CashDistributionReversal" reversal
        JOIN "CashDistribution" distribution ON distribution."id"=reversal."distributionId"
        WHERE distribution."custodyId"=$1 AND distribution."acknowledged"=true
      ),0) AS balance
    `, [custodyId]);
    const shadow = await client.query(`
      SELECT COALESCE(SUM(CASE WHEN "side"='IN' THEN "amountPaise" ELSE -"amountPaise" END),0) AS balance
      FROM "MovementLot" WHERE "accountId"=$1
    `, [accountId]);
    if (BigInt(legacy.rows[0].balance) !== BigInt(shadow.rows[0].balance)) {
      throw new MoneyConflictError(`Cash ledger balance mismatch for ${custodyId}`);
    }
  }
  const pool = await client.query(
    `SELECT "id","legacyCustodyId" FROM "CashLedgerAccount" WHERE "kind"='POOL' AND "active"=true`,
  );
  if (pool.rowCount !== 1) throw new Error(`Expected one active Cash Pool ledger; found ${pool.rowCount}`);
  const legacyPoolId = pool.rows[0].legacyCustodyId as string | null;
  const legacyPool = await client.query(`
    SELECT
      COALESCE((
        SELECT SUM(CASE WHEN receipt."isReversal" THEN -receipt."amountPaise" ELSE receipt."amountPaise" END)
        FROM "CashReceipt" receipt WHERE receipt."state"<>'REVERSED'
      ),0)
      - COALESCE((SELECT SUM("amountPaise") FROM "CashDistribution" WHERE "state"<>'REJECTED'),0)
      + COALESCE((SELECT SUM("amountPaise") FROM "CashDistributionReversal"),0)
      + COALESCE((
        SELECT SUM(CASE WHEN "direction"='in' THEN "amountPaise" ELSE -"amountPaise" END)
        FROM "CustodyEntry" WHERE "custodyId"=$1 AND "reason"<>'distribution'
      ),0) AS balance
  `, [legacyPoolId]);
  const shadowPool = await client.query(`
    SELECT COALESCE(SUM(CASE WHEN allocation."side"='IN' THEN allocation."amountPaise" ELSE -allocation."amountPaise" END),0) AS balance
    FROM "MovementLot" allocation WHERE allocation."accountId"=$1
  `, [pool.rows[0].id]);
  if (BigInt(legacyPool.rows[0].balance) !== BigInt(shadowPool.rows[0].balance)) {
    throw new MoneyConflictError("Cash ledger balance mismatch for Cash Pool");
  }
}

async function reverseCashMovement(
  client: pg.PoolClient,
  originalMovementId: string,
  reversalId: string,
  effectiveDate: string,
  userId: string | null,
  reason: string,
): Promise<string[]> {
  const result = await client.query(`SELECT * FROM "CashMovement" WHERE "id"=$1 FOR UPDATE`, [originalMovementId]);
  if (!result.rowCount) throw new Error("Original source-traced cash movement not found");
  const original = result.rows[0];
  const stateResult = await client.query(`
    SELECT "state" FROM "CashMovementEvent" WHERE "movementId"=$1
    ORDER BY "createdAt" DESC,"id" DESC LIMIT 1
  `, [originalMovementId]);
  const wasInTransit = stateResult.rows[0]?.state === "IN_TRANSIT";
  const allocations = await client.query(`
    SELECT "lotId","accountId","side","amountPaise" FROM "MovementLot"
    WHERE "movementId"=$1 ORDER BY "lotId","side"
  `, [originalMovementId]);
  const outgoing = allocations.rows
    .filter((row) => row.side === "OUT")
    .map((row) => ({ lotId: row.lotId as string, amountPaise: BigInt(row.amountPaise) }));
  const incoming = allocations.rows
    .filter((row) => row.side === "IN")
    .map((row) => ({ lotId: row.lotId as string, amountPaise: BigInt(row.amountPaise) }));
  let fromAccountId: string | null = null;
  let toAccountId: string | null = null;
  let reverseOut: CashLotAllocation[] = [];
  let reverseIn: CashLotAllocation[] = [];
  if (wasInTransit && original.fromAccountId) {
    toAccountId = original.fromAccountId;
    reverseIn = outgoing;
  } else if (original.fromAccountId && original.toAccountId) {
    fromAccountId = original.toAccountId;
    toAccountId = original.fromAccountId;
    reverseOut = incoming;
    reverseIn = outgoing;
  } else if (original.fromAccountId) {
    toAccountId = original.fromAccountId;
    reverseIn = outgoing;
  } else if (original.toAccountId) {
    fromAccountId = original.toAccountId;
    reverseOut = incoming;
  } else {
    throw new Error("Original cash movement has no account");
  }
  const movementId = `cash-movement-reversal-${reversalId}`;
  await postCashMovement(client, {
    id: movementId,
    type: "REVERSAL",
    effectiveDate,
    fromAccountId,
    toAccountId,
    vendorId: original.vendorId,
    partyId: original.partyId,
    sourceType: "REVERSAL",
    sourceId: reversalId,
    amountPaise: BigInt(original.amountPaise),
    vendorDeltaPaise: -BigInt(original.vendorDeltaPaise ?? 0),
    purpose: "Approved reversal",
    counterpartySnapshot: reason,
    userId,
    idempotencyKey: `reversal-post:${reversalId}:cash`,
    reversesId: originalMovementId,
    out: reverseOut,
    incoming: reverseIn,
    eventState: "ACKNOWLEDGED",
  });
  await client.query(`
    INSERT INTO "CashMovementEvent" ("id","movementId","state","actorId","reason","createdAt")
    VALUES ($1,$2,$3,$4,$5,clock_timestamp())
  `, [
    `${originalMovementId}:reversal-approved:${reversalId}`, originalMovementId,
    wasInTransit ? "REJECTED" : "REVERSAL_APPROVED", userId, reason,
  ]);
  const accountIds = [...new Set([original.fromAccountId, original.toAccountId].filter(Boolean) as string[])];
  const legacyAccounts = await client.query(
    `SELECT "legacyCustodyId" FROM "CashLedgerAccount" WHERE "id"=ANY($1::text[]) AND "legacyCustodyId" IS NOT NULL`,
    [accountIds],
  );
  return legacyAccounts.rows.map((row) => row.legacyCustodyId as string);
}

async function requiresOpeningApproval(client: pg.PoolClient, asOfDate: string, amountPaise: number) {
  const threshold = BigInt(process.env.OPENING_APPROVAL_THRESHOLD_PAISE ?? "20000000");
  if (BigInt(amountPaise) > threshold) return true;
  const closed = await client.query(
    `SELECT 1 FROM "DayClose" WHERE ("date" AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata')::date=$1::date AND "status"='APPROVED' LIMIT 1`,
    [asOfDate],
  );
  return Boolean(closed.rowCount);
}

app.get("/health", (_req, res) => res.json({ status: "ok", timestamp: new Date().toISOString() }));

app.post("/auth/login", async (req, res) => {
  const parsed = z.object({ email: z.string().email(), password: z.string().min(8) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json(parsed.error.flatten());
  const attemptKey = loginAttemptKey(parsed.data.email, req.ip);
  const lockedFor = await retryAfter(attemptKey);
  if (lockedFor > 0) return res.status(429).json({ error: "Too many attempts. Try again later.", retryAfterSeconds: lockedFor });
  const result = await pool.query(`SELECT "id","email","name","role","passwordHash","totpEnabled","totpSecret","active" FROM "User" WHERE "email"=$1`, [parsed.data.email.toLowerCase()]);
  const user = result.rows[0];
  const passwordMatches = await bcrypt.compare(parsed.data.password, user?.passwordHash ?? dummyPasswordHash);
  if (!user?.active || !passwordMatches) {
    const { retryAfterSeconds } = await recordAuthFailure(attemptKey);
    await audit(undefined, "FAILED_LOGIN", "User", undefined, null, null, req.ip);
    if (retryAfterSeconds > 0) return res.status(429).json({ error: "Too many attempts. Try again later.", retryAfterSeconds });
    return res.status(401).json({ error: "Invalid credentials" });
  }
  if (user.totpEnabled) return res.json({ requiresTotp: true, challenge: signChallenge({ id: user.id, role: user.role, email: user.email }, "auth_totp") });
  return res.json({ requiresSetup: true, challenge: signChallenge({ id: user.id, role: user.role, email: user.email }, "auth_setup") });
});

app.post("/auth/totp", async (req, res) => {
  const parsed = z.object({ challenge: z.string(), code: z.string().regex(/^\d{6}$/) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json(parsed.error.flatten());
  const payload = verifyChallenge(parsed.data.challenge, "auth_totp");
  if (!payload) return res.status(401).json({ error: "Invalid challenge" });
  const attemptKey = loginAttemptKey(payload.email, req.ip);
  const lockedFor = await retryAfter(attemptKey);
  if (lockedFor > 0) return res.status(429).json({ error: "Too many attempts. Try again later.", retryAfterSeconds: lockedFor });
  const result = await pool.query(`SELECT "totpSecret","totpEnabled","active","role","email" FROM "User" WHERE "id"=$1`, [payload.id]);
  const user = result.rows[0];
  if (!user?.active || !user.totpEnabled || user.role !== payload.role || user.email !== payload.email) {
    await audit(payload.id, "FAILED_TOTP_LOGIN", "User", payload.id, null, { reason: "invalid_account_state" }, req.ip);
    return res.status(401).json({ error: "Invalid TOTP code" });
  }
  const resultTotp = await verify({ secret: user.totpSecret, token: parsed.data.code });
  if (!resultTotp.valid) {
    const { retryAfterSeconds, attemptsRemaining } = await recordAuthFailure(attemptKey);
    await audit(payload.id, "FAILED_TOTP_LOGIN", "User", payload.id, null, { reason: "invalid_code" }, req.ip);
    if (retryAfterSeconds > 0) return res.status(429).json({ error: "Too many attempts. Try again later.", retryAfterSeconds });
    return res.status(401).json({ error: "Invalid TOTP code", attemptsRemaining });
  }
  await clearAuthFailures(attemptKey);
  await audit(payload.id, "TOTP_LOGIN", "User", payload.id, null, null, req.ip);
  issueSession(res, { id: payload.id, role: payload.role, email: payload.email });
  res.json({ authenticated: true, role: payload.role });
});

app.post("/auth/recovery", async (req, res) => {
  const parsed = z.object({ challenge: z.string(), code: z.string().length(8) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json(parsed.error.flatten());
  const payload = verifyChallenge(parsed.data.challenge, "auth_totp");
  if (!payload) return res.status(401).json({ error: "Invalid recovery code" });
  const attemptKey = loginAttemptKey(payload.email, req.ip);
  const lockedFor = await retryAfter(attemptKey);
  if (lockedFor > 0) return res.status(429).json({ error: "Too many attempts. Try again later.", retryAfterSeconds: lockedFor });
  const account = await pool.query(`SELECT "role","email","active","totpEnabled" FROM "User" WHERE "id"=$1`, [payload.id]);
  if (!account.rows[0]?.active || !account.rows[0]?.totpEnabled || account.rows[0].role !== payload.role || account.rows[0].email !== payload.email) {
    await audit(payload.id, "FAILED_RECOVERY_LOGIN", "User", payload.id, null, { reason: "invalid_account_state" }, req.ip);
    return res.status(401).json({ error: "Invalid recovery code" });
  }
  const codeHash = recoveryCodeHash(payload.id, parsed.data.code);
  const client = await pool.connect();
  let used: pg.QueryResult;
  try {
    await client.query("BEGIN");
    used = await client.query(
      `UPDATE "AuthRecoveryCode" SET "usedAt"=CURRENT_TIMESTAMP
       WHERE "userId"=$1 AND "codeHash"=$2 AND "usedAt" IS NULL RETURNING "id"`,
      [payload.id, codeHash],
    );
    if (used.rowCount) {
      await audit(payload.id, "RECOVERY_CODE_LOGIN", "User", payload.id, null, null, req.ip, client);
      await client.query("COMMIT");
    } else {
      await client.query("ROLLBACK");
    }
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
  if (!used.rowCount) {
    const { retryAfterSeconds, attemptsRemaining } = await recordAuthFailure(attemptKey);
    await audit(payload.id, "FAILED_RECOVERY_LOGIN", "User", payload.id, null, { reason: "invalid_code" }, req.ip);
    if (retryAfterSeconds > 0) return res.status(429).json({ error: "Too many attempts. Try again later.", retryAfterSeconds });
    return res.status(401).json({ error: "Invalid recovery code", attemptsRemaining });
  }
  await clearAuthFailures(attemptKey);
  issueSession(res, { id: payload.id, role: account.rows[0].role, email: account.rows[0].email });
  res.json({ authenticated: true });
});

app.post("/auth/totp/setup", async (req, res) => {
  const parsed = z.object({ challenge: z.string().optional() }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json(parsed.error.flatten());
  let userId: string | undefined;
  let userEmail: string | undefined;
  let userRole: Role | undefined;
  if (parsed.data.challenge) {
    const payload = verifyChallenge(parsed.data.challenge, "auth_setup");
    if (!payload) return res.status(401).json({ error: "Invalid setup session" });
    userId = payload.id;
    userEmail = payload.email;
    userRole = payload.role;
  } else {
    authenticate(req, res, () => undefined);
    userId = req.user?.id;
    userEmail = req.user?.email;
    userRole = req.user?.role;
    if (!userId) return;
  }
  const account = await pool.query(`SELECT "active","totpEnabled","role","email" FROM "User" WHERE "id"=$1`, [userId]);
  if (!account.rows[0]?.active || account.rows[0]?.totpEnabled || account.rows[0].role !== userRole || account.rows[0].email !== userEmail) {
    return res.status(403).json({ error: "Two-factor setup is unavailable" });
  }
  const secret = generateSecret();
  const uri = generateURI({ issuer: "Swift Cash Ledger", label: userEmail ?? "user", secret });
  const qrCode = await QRCode.toDataURL(uri, { margin: 1, width: 240 });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`UPDATE "User" SET "totpSecret"=$1,"totpEnabled"=false,"updatedAt"=CURRENT_TIMESTAMP WHERE "id"=$2`, [secret, userId]);
    await audit(userId, "TOTP_SETUP_STARTED", "User", userId, null, { setupStarted: true }, req.ip, client);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
  res.setHeader("Cache-Control", "no-store");
  res.json({ secret, uri, qrCode });
});

app.post("/auth/totp/enable", async (req, res) => {
  const parsed = z.object({ challenge: z.string().optional(), code: z.string().regex(/^\d{6}$/) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json(parsed.error.flatten());
  let userId: string | undefined;
  let userRole: Role | undefined;
  let userEmail: string | undefined;
  if (parsed.data.challenge) {
    const payload = verifyChallenge(parsed.data.challenge, "auth_setup");
    if (!payload) return res.status(401).json({ error: "Invalid setup session" });
    userId = payload.id;
    userRole = payload.role;
    userEmail = payload.email;
  } else {
    authenticate(req, res, () => undefined);
    userId = req.user?.id;
    userRole = req.user?.role;
    userEmail = req.user?.email;
    if (!userId || !userRole || !userEmail) return;
  }
  const recoveryCodes = makeRecoveryCodes();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await client.query(`SELECT "totpSecret","totpEnabled","active","role","email" FROM "User" WHERE "id"=$1 FOR UPDATE`, [userId]);
    if (!result.rows[0]?.active || result.rows[0]?.totpEnabled || result.rows[0].role !== userRole || result.rows[0].email !== userEmail) {
      await client.query("ROLLBACK");
      return res.status(403).json({ error: "Two-factor setup is unavailable" });
    }
    const secret = result.rows[0]?.totpSecret;
    if (!secret) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "Start TOTP setup first" });
    }
    const verified = await verify({ secret, token: parsed.data.code });
    if (!verified.valid) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "Invalid TOTP code" });
    }
    await client.query(`UPDATE "User" SET "totpEnabled"=true,"updatedAt"=CURRENT_TIMESTAMP WHERE "id"=$1`, [userId]);
    for (const code of recoveryCodes) {
      await client.query(`INSERT INTO "AuthRecoveryCode" ("id","userId","codeHash","createdAt") VALUES ($1,$2,$3,CURRENT_TIMESTAMP)`, [`recovery-${randomUUID()}`, userId, recoveryCodeHash(userId, code)]);
    }
    await audit(userId, "TOTP_ENABLED", "User", userId, { totpEnabled: false }, { totpEnabled: true, recoveryCodesGenerated: recoveryCodes.length }, req.ip, client);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
  issueSession(res, { id: userId, role: userRole, email: userEmail });
  res.setHeader("Cache-Control", "no-store");
  res.json({ enabled: true, authenticated: true, recoveryCodes });
});

app.post("/auth/password-reset-request", async (req, res) => {
  const parsed = z.object({ email: z.string().email() }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json(parsed.error.flatten());
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const requestId = `reset-${randomUUID()}`;
    const created = await client.query(
      `INSERT INTO "AuthPasswordResetRequest" ("id","email","requestedAt")
       SELECT $1,"email",CURRENT_TIMESTAMP FROM "User"
       WHERE LOWER("email")=$2 AND "active"=true
         AND NOT EXISTS (
           SELECT 1 FROM "AuthPasswordResetRequest"
           WHERE LOWER("email")=$2 AND "requestedAt">CURRENT_TIMESTAMP-INTERVAL '24 hours'
         )
       RETURNING "id"`,
      [requestId, parsed.data.email.toLowerCase()],
    );
    if (created.rowCount) {
      await audit(undefined, "REQUEST_PASSWORD_RESET", "AuthPasswordResetRequest", requestId, null, { accepted: true }, req.ip, client);
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
  res.setHeader("Cache-Control", "no-store");
  res.status(202).json({ accepted: true });
});

app.post("/auth/password/change", requireRole("OWNER", "CEO", "ACCOUNTS"), async (req, res) => {
  const parsed = z.object({
    currentPassword: z.string().min(8).max(128),
    newPassword: z.string().min(12).max(128),
  }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json(parsed.error.flatten());

  const result = await pool.query(
    `SELECT "id","email","passwordHash","active" FROM "User" WHERE "id"=$1`,
    [req.user?.id],
  );
  const account = result.rows[0];
  if (!account?.active) return res.status(401).json({ error: "Authentication required" });
  const attemptKey = loginAttemptKey(account.email, req.ip);
  const lockedFor = await retryAfter(attemptKey);
  if (lockedFor > 0) return res.status(429).json({ error: "Too many attempts. Try again later.", retryAfterSeconds: lockedFor });
  if (!await bcrypt.compare(parsed.data.currentPassword, account.passwordHash)) {
    const { retryAfterSeconds, attemptsRemaining } = await recordAuthFailure(attemptKey);
    await audit(account.id, "FAILED_PASSWORD_CHANGE", "User", account.id, null, { reason: "invalid_current_password" }, req.ip);
    if (retryAfterSeconds > 0) return res.status(429).json({ error: "Too many attempts. Try again later.", retryAfterSeconds });
    return res.status(401).json({ error: "Current password is incorrect", attemptsRemaining });
  }
  if (parsed.data.currentPassword === parsed.data.newPassword) {
    return res.status(400).json({ error: "New password must be different from the current password" });
  }

  const passwordHash = await bcrypt.hash(parsed.data.newPassword, 12);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const updated = await client.query(
      `UPDATE "User" SET "passwordHash"=$1,"updatedAt"=CURRENT_TIMESTAMP
       WHERE "id"=$2 AND "passwordHash"=$3 AND "active"=true RETURNING "id"`,
      [passwordHash, account.id, account.passwordHash],
    );
    if (!updated.rowCount) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "Password changed during this request. Please try again." });
    }
    await client.query(`
      INSERT INTO "AuditLog" ("id","userId","action","entity","entityId","afterJson","ip","timestamp")
      VALUES (gen_random_uuid()::text,$1,'CHANGE_PASSWORD','User',$2,$3,$4,CURRENT_TIMESTAMP)
    `, [account.id, account.id, JSON.stringify({ passwordChanged: true }), req.ip ?? null]);
    await client.query("COMMIT");
    await clearAuthFailures(attemptKey);
    res.setHeader("Cache-Control", "no-store");
    res.json({ changed: true });
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
});

app.get("/admin/users", requireRole("OWNER"), async (_req, res) => {
  res.setHeader("Cache-Control", "no-store, max-age=0");
  const result = await pool.query(`
    SELECT "id","email","name","role","active","totpEnabled","createdAt"
    FROM "User" ORDER BY "createdAt","name"
  `);
  res.json({ items: result.rows });
});

app.post("/admin/users", requireRole("OWNER"), async (req, res) => {
  const parsed = z.object({
    email: z.string().trim().email(),
    name: z.string().trim().min(2),
    role: z.enum(["OWNER", "CEO", "ACCOUNTS"]),
    password: z.string().min(12).max(128),
  }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json(parsed.error.flatten());
  const passwordHash = await bcrypt.hash(parsed.data.password, 12);
  const id = `user-${randomUUID()}`;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`
      INSERT INTO "User" ("id","email","passwordHash","name","role","totpEnabled","active","createdAt","updatedAt")
      VALUES ($1,$2,$3,$4,$5,false,true,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
    `, [id, parsed.data.email.toLowerCase(), passwordHash, parsed.data.name, parsed.data.role]);
    await client.query(`
      INSERT INTO "AuditLog" ("id","userId","action","entity","entityId","afterJson","ip","timestamp")
      VALUES (gen_random_uuid()::text,$1,'CREATE_USER','User',$2,$3,$4,CURRENT_TIMESTAMP)
    `, [
      req.user?.id ?? null,
      id,
      JSON.stringify({ email: parsed.data.email.toLowerCase(), role: parsed.data.role, name: parsed.data.name }),
      req.ip ?? null,
    ]);
    await client.query("COMMIT");
    res.status(201).json({ id, totpRequired: true });
  } catch (error) {
    await client.query("ROLLBACK");
    const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
    if (code === "23505") return res.status(409).json({ error: "Email already exists" });
    throw error;
  } finally {
    client.release();
  }
});

app.patch("/admin/users/:id", requireRole("OWNER"), async (req, res) => {
  const parsed = z.object({ role: z.enum(["OWNER", "CEO", "ACCOUNTS"]).optional(), active: z.boolean().optional() }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json(parsed.error.flatten());
  if (parsed.data.role === undefined && parsed.data.active === undefined) {
    return res.status(400).json({ error: "Provide a role or active status to update" });
  }
  const entryId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  if (entryId === req.user?.id && (parsed.data.active === false || (parsed.data.role !== undefined && parsed.data.role !== "OWNER"))) {
    return res.status(409).json({ error: "You cannot deactivate or demote your own account" });
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const activeOwners = await client.query(`
      SELECT "id" FROM "User" WHERE "role"='OWNER' AND "active"=true ORDER BY "id" FOR UPDATE
    `);
    const before = (await client.query(
      `SELECT "role","active" FROM "User" WHERE "id"=$1 FOR UPDATE`,
      [entryId],
    )).rows[0];
    if (!before) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "User not found" });
    }
    const removingActiveOwner = before.role === "OWNER" && before.active
      && (parsed.data.active === false || (parsed.data.role !== undefined && parsed.data.role !== "OWNER"));
    if (removingActiveOwner && activeOwners.rows.every((owner) => owner.id === entryId)) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "At least one active Owner must remain" });
    }
    await client.query(`
      UPDATE "User" SET "role"=COALESCE($1,"role"),"active"=COALESCE($2,"active"),"updatedAt"=CURRENT_TIMESTAMP
      WHERE "id"=$3
    `, [parsed.data.role ?? null, parsed.data.active ?? null, entryId]);
    await client.query(`
      INSERT INTO "AuditLog" ("id","userId","action","entity","entityId","beforeJson","afterJson","ip","timestamp")
      VALUES (gen_random_uuid()::text,$1,'UPDATE_USER','User',$2,$3,$4,$5,CURRENT_TIMESTAMP)
    `, [
      req.user?.id ?? null,
      entryId,
      JSON.stringify(before),
      JSON.stringify(parsed.data),
      req.ip ?? null,
    ]);
    await client.query("COMMIT");
    res.json({ id: entryId, updated: true });
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
});

app.post("/admin/users/:id/password", requireRole("OWNER"), async (req, res) => {
  const parsed = z.object({ password: z.string().min(12).max(128) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json(parsed.error.flatten());
  const targetId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  if (targetId === req.user?.id) {
    return res.status(409).json({ error: "Use Change password to update your own password" });
  }
  const passwordHash = await bcrypt.hash(parsed.data.password, 12);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const account = await client.query(
      `SELECT "id","active" FROM "User" WHERE "id"=$1 FOR UPDATE`,
      [targetId],
    );
    if (!account.rowCount || !account.rows[0].active) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Active user not found" });
    }
    await client.query(
      `UPDATE "User" SET "passwordHash"=$1,"updatedAt"=CURRENT_TIMESTAMP WHERE "id"=$2`,
      [passwordHash, targetId],
    );
    await client.query(`
      INSERT INTO "AuditLog" ("id","userId","action","entity","entityId","afterJson","ip","timestamp")
      VALUES (gen_random_uuid()::text,$1,'RESET_USER_PASSWORD','User',$2,$3,$4,CURRENT_TIMESTAMP)
    `, [req.user?.id ?? null, targetId, JSON.stringify({ passwordReset: true }), req.ip ?? null]);
    await client.query("COMMIT");
    res.setHeader("Cache-Control", "no-store");
    res.json({ reset: true, id: targetId });
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
});

app.get("/admin/password-reset-requests", requireRole("OWNER"), async (_req, res) => {
  res.setHeader("Cache-Control", "no-store, max-age=0");
  const result = await pool.query(
    `SELECT "id","email","requestedAt" FROM "AuthPasswordResetRequest"
     WHERE "handledAt" IS NULL ORDER BY "requestedAt" DESC LIMIT 50`,
  );
  res.json({ items: result.rows });
});

app.post("/admin/password-reset-requests/:id/handled", requireRole("OWNER"), async (req, res) => {
  const requestId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await client.query(
      `UPDATE "AuthPasswordResetRequest" SET "handledAt"=CURRENT_TIMESTAMP,"handledById"=$1
       WHERE "id"=$2 AND "handledAt" IS NULL RETURNING "id"`,
      [req.user?.id, requestId],
    );
    if (!result.rowCount) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Reset request not found" });
    }
    await audit(req.user?.id, "HANDLE_PASSWORD_RESET_REQUEST", "AuthPasswordResetRequest", requestId, { handled: false }, { handled: true }, req.ip, client);
    await client.query("COMMIT");
    res.json({ handled: true, id: requestId });
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
});

app.post("/auth/logout", async (req, res) => {
  const token = req.cookies?.access_token;
  if (token) {
    try {
      const payload = jwt.verify(token, process.env.JWT_ACCESS_SECRET ?? "development-access-secret-at-least-32") as Express.Request["user"] & { tokenType?: string; scope?: string };
      if (!payload.scope && (!payload.tokenType || payload.tokenType === "access")) {
        await audit(payload.id, "LOGOUT", "User", payload.id, null, null, req.ip);
      }
    } catch (error) {
      if (!(error instanceof JsonWebTokenError)) throw error;
    }
  }
  res.clearCookie("access_token");
  res.json({ authenticated: false });
});

app.get("/auth/me", requireRole("OWNER", "CEO", "ACCOUNTS"), async (req, res) => {
  const result = await pool.query(`SELECT "id","email","name","role","totpEnabled" FROM "User" WHERE "id"=$1 AND "active"=true`, [req.user?.id]);
  if (!result.rowCount) return res.status(401).json({ error: "User is inactive" });
  res.json(result.rows[0]);
});

function isValidDateInput(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function vendorBankEntryBalanceSql(vendorIdExpression: string) {
  return `COALESCE((
    SELECT SUM(CASE WHEN entry."direction"='IN' THEN entry."amountPaise" ELSE -entry."amountPaise" END)
    FROM "BankEntry" entry
    WHERE entry."vendorId"=${vendorIdExpression}
      AND entry."legacyBankTransferId" IS NULL AND entry."state"='POSTED'
  ),0)`;
}

app.get("/dashboard/summary", requireRole("OWNER", "CEO", "ACCOUNTS"), async (req, res) => {
  const from = req.query.from;
  const to = req.query.to;
  const hasDateRange = from !== undefined || to !== undefined;
  let fromDate: string | null = null;
  let toDate: string | null = null;
  if (hasDateRange) {
    if (!isValidDateInput(from) || !isValidDateInput(to) || from > to) {
      return res.status(400).json({ error: "Provide a valid start and end date." });
    }
    fromDate = from;
    toDate = to;
  }
  const dateParams: [string | null, string | null] = [fromDate, toDate];
  const vendorResult = await pool.query(`
    SELECT v."id",v."displayName" AS name,
      COALESCE((SELECT CASE WHEN o."direction"='TO_TAKE' THEN -o."amountPaise" ELSE o."amountPaise" END FROM "OpeningBalance" o WHERE o."vendorId"=v."id" AND o."state"='ACTIVE' LIMIT 1),0)
      + COALESCE((SELECT SUM(CASE WHEN r."isReversal" THEN -r."amountPaise" ELSE r."amountPaise" END) FROM "CashReceipt" r WHERE r."vendorId"=v."id" AND r."state"!='REVERSED'),0)
      - COALESCE((SELECT SUM(CASE WHEN t."isReversal" THEN -t."amountPaise" ELSE t."amountPaise" END) FROM "BankTransfer" t WHERE t."vendorId"=v."id" AND t."state"!='REVERSED'),0)
      + ${vendorBankEntryBalanceSql('v."id"')}
      + COALESCE((SELECT SUM(CASE WHEN m."isReversal" THEN -1 ELSE 1 END * CASE WHEN m."kind" IN ('VENDOR_BILL','CASH_RETURN') THEN m."amountPaise" ELSE -m."amountPaise" END) FROM "VendorLedgerEntry" m WHERE m."vendorId"=v."id" AND m."state"='POSTED'),0) AS net,
      CASE WHEN
        COALESCE((SELECT CASE WHEN o."direction"='TO_TAKE' THEN -o."amountPaise" ELSE o."amountPaise" END FROM "OpeningBalance" o WHERE o."vendorId"=v."id" AND o."state"='ACTIVE' LIMIT 1),0)
        + COALESCE((SELECT SUM(CASE WHEN r."isReversal" THEN -r."amountPaise" ELSE r."amountPaise" END) FROM "CashReceipt" r WHERE r."vendorId"=v."id" AND r."state"!='REVERSED'),0)
        - COALESCE((SELECT SUM(CASE WHEN t."isReversal" THEN -t."amountPaise" ELSE t."amountPaise" END) FROM "BankTransfer" t WHERE t."vendorId"=v."id" AND t."state"!='REVERSED'),0)
        + ${vendorBankEntryBalanceSql('v."id"')}
        + COALESCE((SELECT SUM(CASE WHEN m."isReversal" THEN -1 ELSE 1 END * CASE WHEN m."kind" IN ('VENDOR_BILL','CASH_RETURN') THEN m."amountPaise" ELSE -m."amountPaise" END) FROM "VendorLedgerEntry" m WHERE m."vendorId"=v."id" AND m."state"='POSTED'),0) < 0
      THEN COALESCE((SELECT FLOOR(EXTRACT(EPOCH FROM (CURRENT_TIMESTAMP-MIN(due."date")))/86400)::integer FROM (
        SELECT t."date" FROM "BankTransfer" t WHERE t."vendorId"=v."id" AND t."state"!='REVERSED' AND t."isReversal"=false
        UNION ALL SELECT m."date" FROM "VendorLedgerEntry" m WHERE m."vendorId"=v."id" AND m."kind"='CASH_PAYMENT' AND m."state"='POSTED'
      ) due),0)
      WHEN
        COALESCE((SELECT CASE WHEN o."direction"='TO_TAKE' THEN -o."amountPaise" ELSE o."amountPaise" END FROM "OpeningBalance" o WHERE o."vendorId"=v."id" AND o."state"='ACTIVE' LIMIT 1),0)
        + COALESCE((SELECT SUM(CASE WHEN r."isReversal" THEN -r."amountPaise" ELSE r."amountPaise" END) FROM "CashReceipt" r WHERE r."vendorId"=v."id" AND r."state"!='REVERSED'),0)
        - COALESCE((SELECT SUM(CASE WHEN t."isReversal" THEN -t."amountPaise" ELSE t."amountPaise" END) FROM "BankTransfer" t WHERE t."vendorId"=v."id" AND t."state"!='REVERSED'),0)
        + ${vendorBankEntryBalanceSql('v."id"')}
        + COALESCE((SELECT SUM(CASE WHEN m."isReversal" THEN -1 ELSE 1 END * CASE WHEN m."kind" IN ('VENDOR_BILL','CASH_RETURN') THEN m."amountPaise" ELSE -m."amountPaise" END) FROM "VendorLedgerEntry" m WHERE m."vendorId"=v."id" AND m."state"='POSTED'),0) > 0
      THEN COALESCE((SELECT FLOOR(EXTRACT(EPOCH FROM (CURRENT_TIMESTAMP-MIN(due."date")))/86400)::integer FROM (
        SELECT r."date" FROM "CashReceipt" r WHERE r."vendorId"=v."id" AND r."state"!='REVERSED' AND r."isReversal"=false
        UNION ALL SELECT entry."date" FROM "BankEntry" entry WHERE entry."vendorId"=v."id"
          AND entry."legacyBankTransferId" IS NULL AND entry."direction"='IN'
          AND entry."reversesId" IS NULL AND entry."state"='POSTED'
        UNION ALL SELECT m."date" FROM "VendorLedgerEntry" m WHERE m."vendorId"=v."id" AND m."kind"='VENDOR_BILL' AND m."state"='POSTED'
      ) due),0)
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
      COALESCE((SELECT SUM(e."amountPaise") FILTER (WHERE e."direction"='in' AND e."reason"<>'distribution') FROM "CustodyEntry" e WHERE e."custodyId"=c."id"),0)
      - COALESCE((SELECT SUM(e."amountPaise") FILTER (WHERE e."direction"='out' AND e."reason"<>'distribution') FROM "CustodyEntry" e WHERE e."custodyId"=c."id"),0)
      + COALESCE((SELECT SUM(d."amountPaise") FROM "CashDistribution" d WHERE d."custodyId"=c."id" AND d."acknowledged"=true),0)
      - COALESCE((SELECT SUM(dr."amountPaise") FROM "CashDistributionReversal" dr JOIN "CashDistribution" d ON d."id"=dr."distributionId" WHERE d."custodyId"=c."id" AND d."acknowledged"=true),0) AS balance
    FROM "CustodyAccount" c
  `);
  const custody = new Map(custodyResult.rows.map((row) => [row.name, BigInt(row.balance)]));
  const transferMonths = (await pool.query(`
    SELECT date_trunc('month',"date") AS month, SUM(CASE WHEN "isReversal" THEN -"amountPaise" ELSE "amountPaise" END) AS amount
    FROM "BankTransfer" WHERE "state"!='REVERSED'
      AND "date" >= date_trunc('month',CURRENT_DATE) - INTERVAL '5 months'
    GROUP BY 1
  `)).rows;
  const receiptMonths = (await pool.query(`
    SELECT date_trunc('month',"date") AS month, SUM(CASE WHEN "isReversal" THEN -"amountPaise" ELSE "amountPaise" END) AS amount
    FROM "CashReceipt" WHERE "state"!='REVERSED'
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
      SELECT t."id",t."date",v."id" AS "vendorId",v."displayName" AS "vendorName",CASE WHEN t."isReversal" THEN 'Transfer reversal' ELSE 'Transfer' END AS "type",t."amountPaise",t."state"::text AS "state",t."utr" AS "reference"
      FROM "BankTransfer" t JOIN "Vendor" v ON v."id"=t."vendorId"
      WHERE t."state"!='REVERSED'
        AND ($1::date IS NULL OR t."date">=$1::date)
        AND ($2::date IS NULL OR t."date"<$2::date+INTERVAL '1 day')
      UNION ALL
      SELECT r."id",r."date",v."id" AS "vendorId",v."displayName" AS "vendorName",CASE WHEN r."isReversal" THEN 'Receipt reversal' ELSE 'Receipt' END AS "type",r."amountPaise",r."state"::text AS "state",r."receivedBy" AS "reference"
      FROM "CashReceipt" r JOIN "Vendor" v ON v."id"=r."vendorId"
      WHERE r."state"!='REVERSED'
        AND ($1::date IS NULL OR r."date">=$1::date)
        AND ($2::date IS NULL OR r."date"<$2::date+INTERVAL '1 day')
      UNION ALL
      SELECT entry."id",entry."date",v."id" AS "vendorId",v."displayName" AS "vendorName",
        CASE WHEN entry."direction"='IN' THEN 'Bank receipt' ELSE 'Bank receipt reversal' END AS "type",
        entry."amountPaise",entry."state",entry."utr" AS "reference"
      FROM "BankEntry" entry JOIN "Vendor" v ON v."id"=entry."vendorId"
      WHERE entry."legacyBankTransferId" IS NULL AND entry."state"='POSTED'
        AND ($1::date IS NULL OR entry."date">=$1::date)
        AND ($2::date IS NULL OR entry."date"<$2::date+INTERVAL '1 day')
    ) entries ORDER BY "date" DESC LIMIT 8
  `, dateParams)).rows.map((row) => ({ ...row, amountPaise: BigInt(row.amountPaise).toString() }));
  const receiptTotal = BigInt((await pool.query(`SELECT COALESCE(SUM(CASE WHEN "isReversal" THEN -"amountPaise" ELSE "amountPaise" END),0) AS total FROM "CashReceipt" WHERE "state"!='REVERSED'`)).rows[0].total);
  const distributionTotal = BigInt((await pool.query(`
    SELECT COALESCE((SELECT SUM("amountPaise") FROM "CashDistribution" WHERE "state"<>'REJECTED'),0)
      - COALESCE((SELECT SUM("amountPaise") FROM "CashDistributionReversal"),0) AS total
  `)).rows[0].total);
  const vendorsOweUs = positions.reduce((sum, item) => sum + (BigInt(item.netPaise) < 0n ? BigInt(item.netPaise) * -1n : 0n), 0n);
  const weOweVendors = positions.reduce((sum, item) => sum + (BigInt(item.netPaise) > 0n ? BigInt(item.netPaise) : 0n), 0n);
  const count = BigInt((await pool.query(`
    SELECT
      (SELECT COUNT(*) FROM "BankTransfer" WHERE "isReversal"=false
        AND ($1::date IS NULL OR "date">=$1::date)
        AND ($2::date IS NULL OR "date"<$2::date+INTERVAL '1 day'))
      + (SELECT COUNT(*) FROM "CashReceipt" WHERE "isReversal"=false
        AND ($1::date IS NULL OR "date">=$1::date)
        AND ($2::date IS NULL OR "date"<$2::date+INTERVAL '1 day'))
      + (SELECT COUNT(*) FROM "BankEntry" WHERE "legacyBankTransferId" IS NULL AND "reversesId" IS NULL
        AND "state"='POSTED'
        AND ($1::date IS NULL OR "date">=$1::date)
        AND ($2::date IS NULL OR "date"<$2::date+INTERVAL '1 day')) AS count
  `, dateParams)).rows[0].count);
  const undistributed = BigInt((await pool.query(`
    SELECT COALESCE(COUNT(*),0) AS count FROM "CashReceipt" r
    WHERE r."isReversal"=false AND r."state" NOT IN ('FULLY_DISTRIBUTED','REVERSED')
      AND NOT EXISTS (SELECT 1 FROM "CashReceipt" reversal WHERE reversal."reversesId"=r."id" AND reversal."isReversal"=true AND reversal."state"!='REVERSED')
      AND r."amountPaise" > COALESCE((SELECT SUM(d."amountPaise") FROM "CashDistribution" d WHERE d."receiptId"=r."id" AND d."state"<>'REJECTED'),0)
        - COALESCE((SELECT SUM(dr."amountPaise") FROM "CashDistributionReversal" dr JOIN "CashDistribution" d ON d."id"=dr."distributionId" WHERE d."receiptId"=r."id"),0)
  `)).rows[0].count);
  const openApprovals = BigInt((await pool.query(`SELECT COALESCE(COUNT(*),0) AS count FROM "Reversal" WHERE "state"='REQUESTED'`)).rows[0].count);
  const disputed = BigInt((await pool.query(`SELECT COALESCE(COUNT(*),0) AS count FROM "Vendor" WHERE "status"='DISPUTED'`)).rows[0].count);
  const missingProofs = BigInt((await pool.query(`
    SELECT
      (SELECT COUNT(*) FROM "BankTransfer" transfer
       WHERE transfer."isReversal"=false AND transfer."state"<>'REVERSED' AND transfer."amountPaise">1000000
         AND transfer."proofUrl" IS NULL
         AND NOT EXISTS (SELECT 1 FROM "ProofAttachment" proof WHERE proof."entityType"='BANK_TRANSFER' AND proof."entityId"=transfer."id"))
      + (SELECT COUNT(*) FROM "BankEntry" entry
         WHERE entry."legacyBankTransferId" IS NULL AND entry."reversesId" IS NULL AND entry."state"='POSTED'
           AND entry."direction"='OUT' AND entry."amountPaise">1000000
           AND NOT EXISTS (SELECT 1 FROM "ProofAttachment" proof WHERE proof."entityType"='BANK_ENTRY' AND proof."entityId"=entry."id")) AS count
  `)).rows[0].count);
  const backdatedEntries = BigInt((await pool.query(`SELECT (SELECT COUNT(*) FROM "BankTransfer" WHERE "date"::date < CURRENT_DATE AND "isReversal"=false) + (SELECT COUNT(*) FROM "CashReceipt" WHERE "date"::date < CURRENT_DATE AND "isReversal"=false) AS count`)).rows[0].count);
  const dayNotClosed = BigInt((await pool.query(`SELECT CASE WHEN EXISTS(SELECT 1 FROM "DayClose" WHERE "date"::date=CURRENT_DATE AND "status"='APPROVED') THEN 0 ELSE 1 END AS count`)).rows[0].count);
  const activity = (await pool.query(`
    SELECT a."id",a."action",a."entity",a."entityId",a."timestamp",
      u."name" AS "actorName",u."email" AS "actorEmail"
    FROM "AuditLog" a LEFT JOIN "User" u ON u."id"=a."userId"
    WHERE ($1::date IS NULL OR a."timestamp">=$1::date)
      AND ($2::date IS NULL OR a."timestamp"<$2::date+INTERVAL '1 day')
    ORDER BY a."timestamp" DESC LIMIT 8
  `, dateParams)).rows;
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

const auditQuerySchema = z.object({
  from: z.string().refine(isValidDateInput, "Invalid start date").optional(),
  to: z.string().refine(isValidDateInput, "Invalid end date").optional(),
  action: z.string().trim().max(80).optional(),
  entity: z.string().trim().max(80).optional(),
  search: z.string().trim().max(120).optional(),
  page: z.coerce.number().int().min(1).max(1_000_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
}).refine((value) => !value.from || !value.to || value.from <= value.to, {
  message: "Start date must not be after end date",
});

app.get("/audit", requireRole("OWNER", "CEO", "ACCOUNTS"), async (req, res) => {
  const parsed = auditQuerySchema.safeParse(req.query);
  if (!parsed.success) return res.status(400).json(parsed.error.flatten());

  const conditions: string[] = [];
  const values: unknown[] = [];
  const addCondition = (condition: (parameter: string) => string, value: unknown) => {
    values.push(value);
    conditions.push(condition(`$${values.length}`));
  };
  if (parsed.data.from) addCondition((parameter) => `a."timestamp">=${parameter}::date`, parsed.data.from);
  if (parsed.data.to) addCondition((parameter) => `a."timestamp"<${parameter}::date+INTERVAL '1 day'`, parsed.data.to);
  if (parsed.data.action) addCondition((parameter) => `a."action"=${parameter}`, parsed.data.action);
  if (parsed.data.entity) addCondition((parameter) => `a."entity"=${parameter}`, parsed.data.entity);
  if (parsed.data.search) {
    addCondition((parameter) => `(a."action" ILIKE ${parameter} OR a."entity" ILIKE ${parameter} OR COALESCE(a."entityId",'') ILIKE ${parameter} OR COALESCE(u."name",'') ILIKE ${parameter} OR COALESCE(u."email",'') ILIKE ${parameter} OR COALESCE(a."beforeJson",'') ILIKE ${parameter} OR COALESCE(a."afterJson",'') ILIKE ${parameter})`, `%${parsed.data.search}%`);
  }
  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  const totalResult = await pool.query(
    `SELECT COUNT(*) AS total FROM "AuditLog" a LEFT JOIN "User" u ON u."id"=a."userId" ${where}`,
    values,
  );
  const pageValues = [...values, parsed.data.pageSize, (parsed.data.page - 1) * parsed.data.pageSize];
  const items = await pool.query(`
    SELECT a."id",a."action",a."entity",a."entityId",a."beforeJson",a."afterJson",a."ip",a."timestamp",
      a."userId",u."name" AS "actorName",u."email" AS "actorEmail",u."role" AS "actorRole"
    FROM "AuditLog" a LEFT JOIN "User" u ON u."id"=a."userId"
    ${where}
    ORDER BY a."timestamp" DESC,a."id" DESC
    LIMIT $${values.length + 1} OFFSET $${values.length + 2}
  `, pageValues);
  const [actions, entities] = await Promise.all([
    pool.query(`SELECT DISTINCT "action" FROM "AuditLog" ORDER BY "action"`),
    pool.query(`SELECT DISTINCT "entity" FROM "AuditLog" ORDER BY "entity"`),
  ]);
  const total = Number(totalResult.rows[0].total);
  res.json({
    items: items.rows,
    page: parsed.data.page,
    pageSize: parsed.data.pageSize,
    total,
    totalPages: Math.ceil(total / parsed.data.pageSize),
    filters: {
      actions: actions.rows.map((row) => row.action),
      entities: entities.rows.map((row) => row.entity),
    },
  });
});

app.get("/vendors", requireRole("OWNER", "CEO", "ACCOUNTS"), async (req, res) => {
  const search = String(req.query.search ?? "").trim();
  const result = await pool.query(`
    SELECT v."id",v."displayName" AS name,v."phone",v."status",account."accountNoLast4",balance.net,
      COALESCE((SELECT CASE WHEN o."direction"='TO_TAKE' THEN -o."amountPaise" ELSE o."amountPaise" END FROM "OpeningBalance" o WHERE o."vendorId"=v."id" AND o."state"='ACTIVE' LIMIT 1),0) AS "openingPaise",
      CASE WHEN balance.net < 0 THEN COALESCE((SELECT FLOOR(EXTRACT(EPOCH FROM (CURRENT_TIMESTAMP-MIN(pending."date")))/86400)::integer FROM (
          SELECT t."date" FROM "BankTransfer" t WHERE t."vendorId"=v."id" AND t."state"!='REVERSED' AND t."isReversal"=false
          UNION ALL SELECT m."date" FROM "VendorLedgerEntry" m WHERE m."vendorId"=v."id" AND m."kind"='CASH_PAYMENT' AND m."state"='POSTED'
        ) pending),0)
        WHEN balance.net > 0 THEN COALESCE((SELECT FLOOR(EXTRACT(EPOCH FROM (CURRENT_TIMESTAMP-MIN(pending."date")))/86400)::integer FROM (
          SELECT r."date" FROM "CashReceipt" r WHERE r."vendorId"=v."id" AND r."state"!='REVERSED' AND r."isReversal"=false
          UNION ALL SELECT entry."date" FROM "BankEntry" entry WHERE entry."vendorId"=v."id"
            AND entry."legacyBankTransferId" IS NULL AND entry."direction"='IN'
            AND entry."reversesId" IS NULL AND entry."state"='POSTED'
          UNION ALL SELECT m."date" FROM "VendorLedgerEntry" m WHERE m."vendorId"=v."id" AND m."kind"='VENDOR_BILL' AND m."state"='POSTED'
        ) pending),0)
        ELSE 0 END AS "pendingDays"
    FROM "Vendor" v
    LEFT JOIN LATERAL (
      SELECT a."accountNoLast4" FROM "VendorBankAccount" a
      WHERE a."vendorId"=v."id" AND a."active"=true
      ORDER BY a."isDefault" DESC,a."createdAt" LIMIT 1
    ) account ON true
    CROSS JOIN LATERAL (
      SELECT
        COALESCE((SELECT CASE WHEN o."direction"='TO_TAKE' THEN -o."amountPaise" ELSE o."amountPaise" END FROM "OpeningBalance" o WHERE o."vendorId"=v."id" AND o."state"='ACTIVE' LIMIT 1),0)
        + COALESCE((SELECT SUM(CASE WHEN r."isReversal" THEN -r."amountPaise" ELSE r."amountPaise" END) FROM "CashReceipt" r WHERE r."vendorId"=v."id" AND r."state"!='REVERSED'),0)
        - COALESCE((SELECT SUM(CASE WHEN t."isReversal" THEN -t."amountPaise" ELSE t."amountPaise" END) FROM "BankTransfer" t WHERE t."vendorId"=v."id" AND t."state"!='REVERSED'),0)
          + ${vendorBankEntryBalanceSql('v."id"')}
        + COALESCE((SELECT SUM(CASE WHEN m."isReversal" THEN -1 ELSE 1 END * CASE WHEN m."kind" IN ('VENDOR_BILL','CASH_RETURN') THEN m."amountPaise" ELSE -m."amountPaise" END) FROM "VendorLedgerEntry" m WHERE m."vendorId"=v."id" AND m."state"='POSTED'),0) AS net
    ) balance
    WHERE $1='' OR v."displayName" ILIKE '%'||$1||'%' OR v."phone" ILIKE '%'||$1||'%'
    ORDER BY v."displayName"
  `, [search]);
  res.json({ items: result.rows.map((row) => ({ ...row, openingPaise: BigInt(row.openingPaise).toString(), pendingDays: Number(row.pendingDays ?? 0), netPaise: BigInt(row.net).toString(), statusText: describeVendorBalance(BigInt(row.net)) })) });
});

app.get("/bank-accounts", requireRole("OWNER", "CEO", "ACCOUNTS"), async (_req, res) => {
  const result = await pool.query(`SELECT "id","name","bankName",RIGHT("accountNo",4) AS "accountNoLast4" FROM "BankAccount" WHERE "active"=true ORDER BY "name"`);
  res.json({ items: result.rows });
});

app.post("/bank-accounts", requireRole("OWNER", "ACCOUNTS"), async (req, res) => {
  const parsed = z.object({
    name: z.string().trim().min(1).max(80),
    bankName: z.string().trim().min(1).max(100),
    accountNo: z.string().trim().regex(/^[0-9 -]{4,34}$/),
  }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json(parsed.error.flatten());
  const accountNo = parsed.data.accountNo.replace(/[\s-]/g, "");
  const id = `company-bank-${randomUUID()}`;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`
      INSERT INTO "BankAccount" ("id","name","bankName","accountNo","active","createdAt","updatedAt")
      VALUES ($1,$2,$3,$4,true,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
    `, [id, parsed.data.name, parsed.data.bankName, accountNo]);
    await audit(req.user?.id, "CREATE_BANK_ACCOUNT", "BankAccount", id, null, {
      name: parsed.data.name,
      bankName: parsed.data.bankName,
      accountNoLast4: accountNo.slice(-4),
    }, req.ip, client);
    await client.query("COMMIT");
    return res.status(201).json({ id, name: parsed.data.name, bankName: parsed.data.bankName, accountNoLast4: accountNo.slice(-4) });
  } catch (error) {
    await client.query("ROLLBACK");
    if ((error as { code?: string }).code === "23505") return res.status(409).json({ error: "This company bank account is already registered" });
    console.error("Unable to create company bank account", error);
    return res.status(500).json({ error: "Unable to create company bank account" });
  } finally {
    client.release();
  }
});

app.get("/bank-accounts/:id/ledger", requireRole("OWNER", "CEO", "ACCOUNTS"), async (req, res) => {
  const from = req.query.from;
  const to = req.query.to;
  if ((from !== undefined && !isValidDateInput(from)) || (to !== undefined && !isValidDateInput(to))
    || (typeof from === "string" && typeof to === "string" && from > to)) {
    return res.status(400).json({ error: "Provide a valid date range." });
  }
  const account = await pool.query(`
    SELECT "id","name","bankName",RIGHT("accountNo",4) AS "accountNoLast4","active"
    FROM "BankAccount" WHERE "id"=$1
  `, [req.params.id]);
  if (!account.rowCount) return res.status(404).json({ error: "Company bank account not found" });
  const entries = await pool.query(`
    SELECT entry."id",entry."date"::text AS "date",entry."direction",entry."amountPaise"::text,
      entry."utr",entry."purpose",entry."state",entry."reversesId",entry."legacyBankTransferId",
      entry."createdAt",vendor."displayName" AS "vendorName",
      reversal."state" AS "reversalState"
    FROM "BankEntry" entry
    LEFT JOIN "Vendor" vendor ON vendor."id"=entry."vendorId"
    LEFT JOIN LATERAL (
      SELECT decision."state" FROM "Reversal" decision
      WHERE decision."entityType"=CASE WHEN entry."legacyBankTransferId" IS NULL THEN 'BankEntry' ELSE 'BankTransfer' END
        AND decision."entityId"=COALESCE(entry."legacyBankTransferId",entry."id")
      ORDER BY decision."createdAt" DESC,decision."id" DESC LIMIT 1
    ) reversal ON true
    WHERE entry."bankAccountId"=$1
    ORDER BY entry."date",entry."createdAt",entry."id"
  `, [req.params.id]);
  let running = 0n;
  let opening = 0n;
  const lines = [];
  for (const entry of entries.rows) {
    const date = String(entry.date).slice(0, 10);
    const amount = BigInt(entry.amountPaise);
    running += entry.direction === "IN" ? amount : -amount;
    if (from && date < from) opening = running;
    if ((from && date < from) || (to && date > to)) continue;
    lines.push({
      ...entry,
      amountPaise: amount.toString(),
      isReversal: Boolean(entry.reversesId),
      reversalEntity: entry.legacyBankTransferId ? "BankTransfer" : "BankEntry",
      reversalEntityId: entry.legacyBankTransferId ?? entry.id,
      runningPaise: running.toString(),
    });
  }
  const closing = to ? lines.at(-1)?.runningPaise ?? opening.toString() : running.toString();
  res.json({
    account: account.rows[0],
    balanceType: "RECORDED_TRANSACTIONS",
    openingPaise: opening.toString(),
    closingPaise: closing,
    currentPaise: running.toString(),
    items: lines,
  });
});

app.post("/proofs", requireRole("OWNER", "ACCOUNTS"), receiveProofFile, async (req, res) => {
  const file = req.file;
  if (!file) return res.status(400).json({ error: "Select one proof file to upload." });
  const parsed = z.object({
    entityType: z.enum(["BANK_TRANSFER", "CASH_RECEIPT", "VENDOR_LEDGER_ENTRY", "BANK_ENTRY", "CASH_MOVEMENT"]),
    entityId: z.string().trim().min(1).max(200),
    idempotencyKey: z.string().uuid(),
  }).safeParse(req.body);
  if (!parsed.success) {
    await removeStagedProof(file.path);
    return res.status(400).json(parsed.error.flatten());
  }
  let inspected: Awaited<ReturnType<typeof inspectProofFile>>;
  try {
    inspected = await inspectProofFile(file.path);
  } catch (error) {
    await removeStagedProof(file.path);
    return res.status(415).json({ error: error instanceof Error ? error.message : "Unsupported proof file." });
  }
  if (inspected.mimeType !== file.mimetype) {
    await removeStagedProof(file.path);
    return res.status(415).json({ error: "The file content does not match its declared PDF, PNG, or JPEG type." });
  }
  const originalName = file.originalname.normalize("NFC").replace(/[\/\\\u0000-\u001f\u007f]/g, "_").slice(0, 180) || "proof";
  const { entityType, entityId, idempotencyKey } = parsed.data;
  const client = await pool.connect().catch(async (error: unknown) => {
    await removeStagedProof(file.path);
    throw error;
  });
  try {
    await client.query("BEGIN");
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`idempotency:ProofAttachment:${idempotencyKey}`]);
    const previous = await client.query(`
      SELECT "id","entityType","entityId","sha256","mimeType","sizeBytes"
      FROM "ProofAttachment" WHERE "idempotencyKey"=$1 FOR SHARE
    `, [idempotencyKey]);
    if (previous.rowCount) {
      const existing = previous.rows[0];
      await client.query("COMMIT");
      await removeStagedProof(file.path);
      if (existing.entityType !== entityType || existing.entityId !== entityId
        || existing.sha256 !== inspected.sha256 || existing.mimeType !== inspected.mimeType
        || Number(existing.sizeBytes) !== file.size) {
        return res.status(409).json({ error: "This idempotency key was already used for a different proof upload." });
      }
      return res.status(200).json({ id: existing.id, idempotent: true });
    }
    const targetTable = proofEntityTables[entityType];
    const target = await client.query(`SELECT "id" FROM "${targetTable}" WHERE "id"=$1 FOR KEY SHARE`, [entityId]);
    if (!target.rowCount) {
      await client.query("ROLLBACK");
      await removeStagedProof(file.path);
      return res.status(404).json({ error: "The ledger entry for this proof was not found." });
    }
    const id = `proof-${randomUUID()}`;
    await client.query(`
      INSERT INTO "ProofAttachment" (
        "id","entityType","entityId","storageKey","originalName","mimeType","sizeBytes","sha256","idempotencyKey","uploadedById","createdAt"
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,CURRENT_TIMESTAMP)
    `, [id, entityType, entityId, file.filename, originalName, inspected.mimeType, file.size, inspected.sha256, idempotencyKey, req.user?.id]);
    await audit(req.user?.id, "UPLOAD_PROOF", entityType, entityId, null, {
      proofId: id,
      originalName,
      mimeType: inspected.mimeType,
      sizeBytes: file.size,
    }, req.ip, client);
    await client.query("COMMIT");
    return res.status(201).json({ id, entityType, entityId, originalName, mimeType: inspected.mimeType, sizeBytes: file.size });
  } catch (error) {
    await client.query("ROLLBACK");
    await removeStagedProof(file.path);
    if ((error as { code?: string }).code === "23505") return res.status(409).json({ error: "A proof with this idempotency key already exists." });
    console.error("Unable to save proof metadata", error);
    return res.status(500).json({ error: "Unable to save proof metadata." });
  } finally {
    client.release();
  }
});

app.get("/proofs", requireRole("OWNER", "CEO", "ACCOUNTS"), async (req, res) => {
  const query = z.object({
    vendorId: z.string().trim().min(1).max(200).optional(),
    entityType: z.enum(["BANK_TRANSFER", "CASH_RECEIPT", "VENDOR_LEDGER_ENTRY", "BANK_ENTRY", "CASH_MOVEMENT"]).optional(),
    entityId: z.string().trim().min(1).max(200).optional(),
  }).safeParse(req.query);
  if (!query.success) return res.status(400).json(query.error.flatten());
  if (query.data.vendorId && !query.data.entityType && !query.data.entityId) {
    const result = await pool.query(`
      SELECT proof."id",proof."entityType",proof."entityId",proof."originalName",proof."mimeType",proof."sizeBytes",proof."createdAt",
        target."entityLabel",target."date"::text AS "entryDate",target."amountPaise"::text AS "amountPaise"
      FROM "ProofAttachment" proof
      JOIN (
        SELECT 'BANK_TRANSFER' AS "entityType","id","vendorId","date","amountPaise",COALESCE(NULLIF("utr",''),"purpose") AS "entityLabel" FROM "BankTransfer"
        UNION ALL SELECT 'CASH_RECEIPT',"id","vendorId","date","amountPaise",COALESCE(NULLIF("receivedBy",''),"purpose") FROM "CashReceipt"
        UNION ALL SELECT 'VENDOR_LEDGER_ENTRY',"id","vendorId","date","amountPaise",COALESCE(NULLIF("reference",''),"note","kind"::text) FROM "VendorLedgerEntry"
        UNION ALL SELECT 'BANK_ENTRY',"id","vendorId","date","amountPaise",COALESCE(NULLIF("utr",''),"purpose") FROM "BankEntry"
        UNION ALL SELECT 'CASH_MOVEMENT',"id","vendorId","effectiveDate","amountPaise",COALESCE(NULLIF("purpose",''),"type") FROM "CashMovement"
      ) target ON target."entityType"=proof."entityType" AND target."id"=proof."entityId"
      WHERE target."vendorId"=$1
      ORDER BY proof."createdAt" DESC,proof."id"
    `, [query.data.vendorId]);
    return res.json({ items: result.rows.map((row) => ({ ...row, sizeBytes: Number(row.sizeBytes), downloadUrl: `/api/proofs/${row.id}/file` })) });
  }
  if (!query.data.entityType || !query.data.entityId || query.data.vendorId) {
    return res.status(400).json({ error: "Provide either a vendorId or both entityType and entityId." });
  }
  const targetTable = proofEntityTables[query.data.entityType];
  const target = await pool.query(`SELECT "id" FROM "${targetTable}" WHERE "id"=$1`, [query.data.entityId]);
  if (!target.rowCount) return res.status(404).json({ error: "The ledger entry was not found." });
  const result = await pool.query(`
    SELECT proof."id",proof."entityType",proof."entityId",proof."originalName",proof."mimeType",proof."sizeBytes",proof."createdAt",
      actor."name" AS "uploadedBy"
    FROM "ProofAttachment" proof LEFT JOIN "User" actor ON actor."id"=proof."uploadedById"
    WHERE proof."entityType"=$1 AND proof."entityId"=$2
    ORDER BY proof."createdAt",proof."id"
  `, [query.data.entityType, query.data.entityId]);
  return res.json({ items: result.rows.map((row) => ({ ...row, sizeBytes: Number(row.sizeBytes), downloadUrl: `/api/proofs/${row.id}/file` })) });
});

app.get("/proofs/:id/file", requireRole("OWNER", "CEO", "ACCOUNTS"), async (req, res) => {
  const result = await pool.query(`
    SELECT "id","storageKey","mimeType","sha256" FROM "ProofAttachment" WHERE "id"=$1
  `, [req.params.id]);
  if (!result.rowCount) return res.status(404).json({ error: "Proof not found." });
  const proof = result.rows[0];
  const extension = proof.mimeType === "application/pdf" ? "pdf" : proof.mimeType === "image/png" ? "png" : proof.mimeType === "image/jpeg" ? "jpg" : null;
  if (!extension || !/^[0-9a-f-]{36}$/.test(proof.storageKey)) {
    console.error("Proof metadata contains an invalid storage key or file type", proof.id);
    return res.status(500).json({ error: "Proof storage metadata is invalid." });
  }
  let contents: Buffer;
  try {
    contents = await readFile(resolve(proofStorageDir, proof.storageKey));
  } catch (error) {
    console.error("Unable to read stored proof", proof.id, error);
    return res.status(500).json({ error: "The proof file is missing from private storage." });
  }
  if (createHash("sha256").update(contents).digest("hex") !== proof.sha256) {
    console.error("Stored proof checksum does not match metadata", proof.id);
    return res.status(500).json({ error: "The proof file failed its integrity check." });
  }
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Content-Disposition", `inline; filename="proof-${proof.id}.${extension}"`);
  res.type(proof.mimeType).send(contents);
});

app.get("/parties", requireRole("OWNER", "CEO", "ACCOUNTS"), async (_req, res) => {
  const result = await pool.query(`
    SELECT party."id",party."name",party."kind",party."active",party."createdAt",
      COUNT(movement."id")::int AS "entryCount",
      COALESCE(SUM(CASE WHEN movement."reversesId" IS NULL THEN movement."amountPaise" ELSE -movement."amountPaise" END),0)::text AS "netPaidPaise"
    FROM "Party" party
    LEFT JOIN "CashMovement" movement ON movement."partyId"=party."id"
    GROUP BY party."id"
    ORDER BY party."kind",party."name",party."id"
  `);
  res.json({ items: result.rows });
});

app.post("/parties", requireRole("OWNER", "ACCOUNTS"), async (req, res) => {
  const parsed = z.object({
    name: z.string().trim().min(1).max(120),
    kind: z.enum(["PERSON", "PLACE", "EXPENSE_HEAD"]),
  }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json(parsed.error.flatten());
  const normalizedName = parsed.data.name.replace(/\s+/g, " ").toLocaleLowerCase("en");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`party:${parsed.data.kind}:${normalizedName}`]);
    const existing = await client.query(`
      SELECT "id" FROM "Party"
      WHERE "kind"=$1 AND lower(regexp_replace(btrim("name"), '[[:space:]]+', ' ', 'g'))=$2
      LIMIT 1 FOR SHARE
    `, [parsed.data.kind, normalizedName]);
    if (existing.rowCount) throw new MoneyConflictError("A party with this name and type already exists");
    const id = `party-${randomUUID()}`;
    await client.query(`
      INSERT INTO "Party" ("id","name","kind","active","createdAt","updatedAt")
      VALUES ($1,$2,$3,true,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
    `, [id, parsed.data.name.replace(/\s+/g, " "), parsed.data.kind]);
    await audit(req.user?.id, "CREATE_PARTY", "Party", id, null, parsed.data, req.ip, client);
    await client.query("COMMIT");
    return res.status(201).json({ id, ...parsed.data });
  } catch (error) {
    await client.query("ROLLBACK");
    if (isMoneyConflict(error)) return res.status(409).json({ error: error.message });
    if ((error as { code?: string }).code === "23505") return res.status(409).json({ error: "A party with this name and type already exists" });
    console.error("Unable to create party", error);
    return res.status(500).json({ error: "Unable to create party" });
  } finally {
    client.release();
  }
});

app.get("/parties/:id/ledger", requireRole("OWNER", "CEO", "ACCOUNTS"), async (req, res) => {
  const party = await pool.query(`SELECT "id","name","kind","active" FROM "Party" WHERE "id"=$1`, [req.params.id]);
  if (!party.rowCount) return res.status(404).json({ error: "Party not found" });
  const entries = await pool.query(`
    SELECT movement."id",movement."effectiveDate"::text AS "date",movement."type",
      movement."amountPaise"::text,movement."purpose",movement."counterpartySnapshot",
      movement."reversesId",movement."createdAt",actor."name" AS "recordedBy"
    FROM "CashMovement" movement
    LEFT JOIN "User" actor ON actor."id"=movement."userId"
    WHERE movement."partyId"=$1
    ORDER BY movement."effectiveDate",movement."sequence",movement."id"
  `, [req.params.id]);
  let running = 0n;
  const lines = entries.rows.map((entry) => {
    const amount = BigInt(entry.amountPaise);
    running += entry.reversesId ? -amount : amount;
    return { ...entry, amountPaise: amount.toString(), runningPaise: running.toString() };
  });
  res.json({
    party: party.rows[0],
    balanceMeaning: "NET_CASH_PAID",
    netPaidPaise: running.toString(),
    items: lines,
  });
});

async function cashPositionOnDate(poolOrClient: pg.Pool | pg.PoolClient, date: string) {
  const [balance, inTransit] = await Promise.all([
    poolOrClient.query(`
      SELECT COALESCE(SUM(CASE WHEN allocation."side"='IN' THEN allocation."amountPaise" ELSE -allocation."amountPaise" END),0) AS balance
      FROM "MovementLot" allocation
      JOIN "CashMovement" movement ON movement."id"=allocation."movementId"
      JOIN "CashLedgerAccount" account ON account."id"=allocation."accountId"
      WHERE account."kind" IN ('POOL','CUSTODY') AND movement."effectiveDate"<=$1::date
    `, [date]),
    poolOrClient.query(`
      SELECT COALESCE(SUM(movement."amountPaise"),0) AS amount
      FROM "CashMovement" movement
      JOIN LATERAL (
        SELECT event."state" FROM "CashMovementEvent" event
        WHERE event."movementId"=movement."id"
        ORDER BY event."createdAt" DESC,event."id" DESC LIMIT 1
      ) state ON state."state"='IN_TRANSIT'
      WHERE movement."effectiveDate"<=$1::date
    `, [date]),
  ]);
  return {
    systemPaise: BigInt(balance.rows[0].balance).toString(),
    inTransitPaise: BigInt(inTransit.rows[0].amount).toString(),
  };
}

app.get("/day-close", requireRole("OWNER", "CEO", "ACCOUNTS"), async (req, res) => {
  const date = req.query.date === undefined ? businessDateNow() : req.query.date;
  if (!isValidDateInput(date)) return res.status(400).json({ error: "Provide a valid business date." });
  const [dayClose, position] = await Promise.all([
    pool.query(`
      SELECT "id","status","countedPaise","systemPaise","differencePaise","countReason",
        "countedById","approvedById","countedAt","approvedAt","countIdempotencyKey"
      FROM "DayClose" WHERE "date"::date=$1::date
    `, [date]),
    cashPositionOnDate(pool, date),
  ]);
  const row = dayClose.rows[0];
  res.json({
    date,
    status: row?.status ?? "OPEN",
    countedPaise: row?.countedPaise == null ? null : BigInt(row.countedPaise).toString(),
    systemPaise: row?.systemPaise == null ? position.systemPaise : BigInt(row.systemPaise).toString(),
    currentSystemPaise: position.systemPaise,
    differencePaise: row?.differencePaise == null ? null : BigInt(row.differencePaise).toString(),
    inTransitPaise: position.inTransitPaise,
    reason: row?.countReason ?? null,
    countedAt: row?.countedAt ?? null,
    approvedAt: row?.approvedAt ?? null,
  });
});

app.post("/day-close/count", requireRole("OWNER", "ACCOUNTS"), async (req, res) => {
  const parsed = z.object({
    date: z.string().refine(isValidDateInput, "Invalid business date"),
    countedPaise: z.number().int().nonnegative().safe(),
    reason: z.string().trim().max(500).optional(),
    idempotencyKey: z.string().uuid(),
  }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json(parsed.error.flatten());
  if (parsed.data.date > businessDateNow()) return res.status(400).json({ error: "Day close cannot be future dated." });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`day-close:${parsed.data.date}`]);
    const position = await cashPositionOnDate(client, parsed.data.date);
    const systemPaise = BigInt(position.systemPaise);
    const countedPaise = BigInt(parsed.data.countedPaise);
    const differencePaise = countedPaise - systemPaise;
    if (differencePaise !== 0n && (parsed.data.reason?.trim().length ?? 0) < 10) {
      throw new Error("Explain any cash difference in at least 10 characters.");
    }
    const existing = await client.query(
      `SELECT * FROM "DayClose" WHERE "date"::date=$1::date FOR UPDATE`,
      [parsed.data.date],
    );
    if (existing.rowCount && existing.rows[0].status === "APPROVED") {
      throw new MoneyConflictError("This date is already approved and locked");
    }
    const before = existing.rows[0] ?? null;
    if (before?.countIdempotencyKey === parsed.data.idempotencyKey) {
      if (BigInt(before.countedPaise) !== countedPaise || before.countReason !== (parsed.data.reason?.trim() || null)) {
        throw new MoneyConflictError("Idempotency key was already used for a different cash count");
      }
      await client.query("COMMIT");
      return res.status(200).json({ id: before.id, status: before.status, idempotent: true });
    }
    const dayCloseId = before?.id ?? `day-close-${randomUUID()}`;
    if (before) {
      await client.query(`
        UPDATE "DayClose" SET "status"='COUNTED',"countedPaise"=$2,"systemPaise"=$3,
          "differencePaise"=$4,"countReason"=$5,"countIdempotencyKey"=$6,
          "countedById"=$7,"countedAt"=CURRENT_TIMESTAMP,"updatedAt"=CURRENT_TIMESTAMP
        WHERE "id"=$1
      `, [
        dayCloseId, countedPaise.toString(), systemPaise.toString(), differencePaise.toString(),
        parsed.data.reason?.trim() || null, parsed.data.idempotencyKey, req.user?.id,
      ]);
    } else {
      await client.query(`
        INSERT INTO "DayClose" (
          "id","date","status","countedPaise","systemPaise","differencePaise","countReason",
          "countIdempotencyKey","countedById","countedAt","createdAt","updatedAt"
        ) VALUES ($1,$2::date,'COUNTED',$3,$4,$5,$6,$7,$8,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
      `, [
        dayCloseId, parsed.data.date, countedPaise.toString(), systemPaise.toString(),
        differencePaise.toString(), parsed.data.reason?.trim() || null,
        parsed.data.idempotencyKey, req.user?.id,
      ]);
    }
    await audit(req.user?.id, "COUNT_DAY_CLOSE", "DayClose", dayCloseId, before, {
      date: parsed.data.date,
      status: "COUNTED",
      countedPaise: countedPaise.toString(),
      systemPaise: systemPaise.toString(),
      differencePaise: differencePaise.toString(),
      reason: parsed.data.reason?.trim() || null,
    }, req.ip, client);
    await client.query("COMMIT");
    return res.status(before ? 200 : 201).json({
      id: dayCloseId,
      status: "COUNTED",
      countedPaise: countedPaise.toString(),
      systemPaise: systemPaise.toString(),
      differencePaise: differencePaise.toString(),
    });
  } catch (error) {
    await client.query("ROLLBACK");
    if (isMoneyConflict(error) || (error as { code?: string }).code === "23505") {
      return res.status(409).json({ error: error instanceof Error ? error.message : "Day close conflicts with an existing record" });
    }
    return res.status(400).json({ error: error instanceof Error ? error.message : "Unable to record cash count" });
  } finally {
    client.release();
  }
});

app.post("/day-close/:date/approve", requireRole("OWNER"), async (req, res) => {
  const date = Array.isArray(req.params.date) ? req.params.date[0] : req.params.date;
  if (!isValidDateInput(date)) return res.status(400).json({ error: "Provide a valid business date." });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`day-close:${date}`]);
    const result = await client.query(
      `SELECT * FROM "DayClose" WHERE "date"::date=$1::date FOR UPDATE`,
      [date],
    );
    if (!result.rowCount || result.rows[0].status !== "COUNTED") {
      throw new MoneyConflictError("A counted day close is required before approval");
    }
    const row = result.rows[0];
    const position = await cashPositionOnDate(client, date);
    if (BigInt(position.systemPaise) !== BigInt(row.systemPaise)) {
      throw new MoneyConflictError("Cash ledger changed after the count; record a fresh count before approval");
    }
    if (BigInt(row.differencePaise) !== 0n && (row.countReason?.trim().length ?? 0) < 10) {
      throw new MoneyConflictError("A reason is required before approving a cash difference");
    }
    await client.query(`
      UPDATE "DayClose" SET "status"='APPROVED',"approvedById"=$2,
        "approvedAt"=CURRENT_TIMESTAMP,"updatedAt"=CURRENT_TIMESTAMP
      WHERE "id"=$1
    `, [row.id, req.user?.id]);
    await audit(req.user?.id, "APPROVE_DAY_CLOSE", "DayClose", row.id, {
      status: "COUNTED",
      countedPaise: BigInt(row.countedPaise).toString(),
      systemPaise: BigInt(row.systemPaise).toString(),
      differencePaise: BigInt(row.differencePaise).toString(),
    }, { status: "APPROVED", date }, req.ip, client);
    await client.query("COMMIT");
    return res.json({ id: row.id, status: "APPROVED", date });
  } catch (error) {
    await client.query("ROLLBACK");
    return res.status(isMoneyConflict(error) ? 409 : 400).json({
      error: error instanceof Error ? error.message : "Unable to approve day close",
    });
  } finally {
    client.release();
  }
});

app.post("/vendors", requireRole("OWNER", "ACCOUNTS"), async (req, res) => {
  const parsed = z.object({
    name: z.string().trim().min(1),
    phone: z.string().trim().max(20).optional().default("").refine((value) => value === "" || (/^\+?[0-9\s()-]+$/.test(value) && value.replace(/\D/g, "").length >= 10), "Phone must contain at least 10 digits"),
    bankHolder: z.string().trim().optional().default(""),
    bankName: z.string().trim().optional().default(""),
    accountNo: z.string().trim().optional().default("").refine((value) => value === "" || /^[0-9]{9,18}$/.test(value), "Account number must contain 9 to 18 digits"),
    ifsc: z.string().trim().transform((value) => value.toUpperCase()).optional().default("").refine((value) => value === "" || /^[A-Z]{4}0[A-Z0-9]{6}$/.test(value), "IFSC is invalid"),
    gstinPan: z.string().optional().transform((value) => value?.trim().toUpperCase() ?? ""),
    notes: z.string().optional(),
    idempotencyKey: z.string().uuid(),
    opening: openingSchema().optional(),
  }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json(parsed.error.flatten());
  const data = parsed.data;
  const hasBankDetails = Boolean(data.bankName || data.accountNo || data.ifsc);
  if (hasBankDetails && (!data.bankName || !data.accountNo || !data.ifsc)) {
    return res.status(400).json({ error: "Enter bank name, account number and IFSC together, or leave all three blank." });
  }
  const gstinPattern = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
  const panPattern = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
  const gstin = gstinPattern.test(data.gstinPan) && panPattern.test(data.gstinPan.slice(2, 12)) ? data.gstinPan : null;
  const pan = gstin ? gstin.slice(2, 12) : panPattern.test(data.gstinPan) ? data.gstinPan : null;
  if (data.gstinPan && !gstin && !pan) return res.status(400).json({ error: "GSTIN/PAN is invalid" });
  const accountHash = data.accountNo ? hashVendorAccountNo(data.accountNo) : null;
  const encryptedAccount = data.accountNo ? encryptVendorAccountNo(data.accountNo) : null;
  const existing = await pool.query(
    `SELECT v."id" FROM "Vendor" v
     LEFT JOIN "VendorBankAccount" a ON a."vendorId"=v."id"
     WHERE ($1::text IS NOT NULL AND v."phone"=$1)
        OR ($2::text IS NOT NULL AND a."accountNoHash"=$2)`,
    [data.phone || null, accountHash],
  );
  if (existing.rowCount) return res.status(409).json({ error: "Duplicate phone or account number" });

  const client = await pool.connect();
  const id = `vendor-${randomUUID()}`;
  try {
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO "Vendor" ("id","displayName","legalName","phone","gstin","pan","notes","createdAt","updatedAt")
       VALUES ($1,$2,$3,$4,$5,$6,$7,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
      [id, data.name, data.bankHolder || null, data.phone || null, gstin, pan, data.notes ?? null],
    );
    if (hasBankDetails) {
      await client.query(
        `INSERT INTO "VendorBankAccount" ("id","vendorId","label","bankName","accountNoEncrypted","accountNoHash","accountNoLast4","ifsc","isDefault","active","createdAt","updatedAt")
         VALUES ($1,$2,'Primary',$3,$4,$5,$6,$7,true,true,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
        [`vendor-bank-${randomUUID()}`, id, data.bankName, encryptedAccount, accountHash, data.accountNo.slice(-4), data.ifsc],
      );
    }
    let openingBalanceId: string | undefined;
    let openingState: string | undefined;
    if (data.opening && data.opening.amountPaise > 0) {
      openingState = await requiresOpeningApproval(client, data.opening.asOfDate, data.opening.amountPaise)
        ? "PENDING_APPROVAL"
        : "ACTIVE";
      openingBalanceId = `opening-${randomUUID()}`;
      await client.query(
        `INSERT INTO "OpeningBalance" ("id","vendorId","direction","amountPaise","asOfDate","note","state","createdById","idempotencyKey","createdAt")
         VALUES ($1,$2,$3,$4,$5::date,$6,$7::"OpeningBalanceState",$8,$9,CURRENT_TIMESTAMP)`,
        [openingBalanceId, id, data.opening.direction, data.opening.amountPaise.toString(), data.opening.asOfDate, data.opening.note ?? null, openingState, req.user?.id ?? null, `${data.idempotencyKey}:opening`],
      );
    }
    await client.query(
      `INSERT INTO "AuditLog" ("id","userId","action","entity","entityId","afterJson","ip","timestamp")
       VALUES (gen_random_uuid()::text,$1,'CREATE_VENDOR','Vendor',$2,$3,$4,CURRENT_TIMESTAMP)`,
      [req.user?.id ?? null, id, JSON.stringify({ name: data.name, phone: data.phone || null, bankName: data.bankName || null }), req.ip ?? null],
    );
    if (openingBalanceId && data.opening && openingState) {
      await audit(req.user?.id, "CREATE_OPENING_BALANCE", "OpeningBalance", openingBalanceId, null, {
        vendorId: id,
        direction: data.opening.direction,
        amountPaise: data.opening.amountPaise,
        asOfDate: data.opening.asOfDate,
        note: data.opening.note ?? null,
        state: openingState,
      }, req.ip, client);
    }
    await client.query("COMMIT");
    res.status(201).json({ id, maskedAccountNo: data.accountNo ? `••••${data.accountNo.slice(-4)}` : null });
  } catch (error: any) {
    await client.query("ROLLBACK");
    res.status(400).json({ error: error.message });
  } finally {
    client.release();
  }
});

app.post("/vendors/:id/bank-details", requireRole("OWNER", "ACCOUNTS"), async (req, res) => {
  const parsed = z.object({
    bankHolder: z.string().trim().max(120).optional().default(""),
    bankName: z.string().trim().min(1).max(120),
    accountNo: z.string().trim().optional().default("").refine((value) => value === "" || /^[0-9]{9,18}$/.test(value), "Account number must contain 9 to 18 digits"),
    ifsc: z.string().trim().transform((value) => value.toUpperCase()).refine((value) => /^[A-Z]{4}0[A-Z0-9]{6}$/.test(value), "IFSC is invalid"),
  }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json(parsed.error.flatten());
  const data = parsed.data;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const vendor = await client.query(`SELECT "id" FROM "Vendor" WHERE "id"=$1 FOR UPDATE`, [req.params.id]);
    if (!vendor.rowCount) throw new Error("Vendor not found");
    const current = await client.query(`
      SELECT "id","accountNoEncrypted","accountNoHash","accountNoLast4","bankName","ifsc"
      FROM "VendorBankAccount" WHERE "vendorId"=$1
      ORDER BY "isDefault" DESC,"active" DESC,"createdAt" LIMIT 1 FOR UPDATE
    `, [req.params.id]);
    if (!data.accountNo && !current.rowCount) throw new Error("Account number is required when adding bank details");
    const accountNoHash = data.accountNo ? hashVendorAccountNo(data.accountNo) : current.rows[0].accountNoHash;
    const accountNoEncrypted = data.accountNo ? encryptVendorAccountNo(data.accountNo) : current.rows[0].accountNoEncrypted;
    const accountNoLast4 = data.accountNo ? data.accountNo.slice(-4) : current.rows[0].accountNoLast4;
    if (data.accountNo) {
      const duplicate = await client.query(`
        SELECT "id" FROM "VendorBankAccount"
        WHERE "ifsc"=$1 AND "accountNoHash"=$2 AND "id"<>COALESCE($3,'')
      `, [data.ifsc, accountNoHash, current.rows[0]?.id ?? null]);
      if (duplicate.rowCount) throw new Error("This bank account is already assigned to another vendor");
    }
    await client.query(`UPDATE "Vendor" SET "legalName"=$2,"updatedAt"=CURRENT_TIMESTAMP WHERE "id"=$1`, [
      req.params.id, data.bankHolder || null,
    ]);
    let accountId: string;
    if (current.rowCount) {
      accountId = current.rows[0].id;
      await client.query(`
        UPDATE "VendorBankAccount" SET "bankName"=$2,"accountNoEncrypted"=$3,"accountNoHash"=$4,
          "accountNoLast4"=$5,"ifsc"=$6,"isDefault"=true,"active"=true,"updatedAt"=CURRENT_TIMESTAMP
        WHERE "id"=$1
      `, [accountId, data.bankName, accountNoEncrypted, accountNoHash, accountNoLast4, data.ifsc]);
      await client.query(`UPDATE "VendorBankAccount" SET "isDefault"=false WHERE "vendorId"=$1 AND "id"<>$2`, [
        req.params.id, accountId,
      ]);
    } else {
      accountId = `vendor-bank-${randomUUID()}`;
      await client.query(`
        INSERT INTO "VendorBankAccount" (
          "id","vendorId","label","bankName","accountNoEncrypted","accountNoHash","accountNoLast4",
          "ifsc","isDefault","active","createdAt","updatedAt"
        ) VALUES ($1,$2,'Primary',$3,$4,$5,$6,$7,true,true,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
      `, [accountId, req.params.id, data.bankName, accountNoEncrypted, accountNoHash, accountNoLast4, data.ifsc]);
    }
    await client.query(`
      INSERT INTO "AuditLog" ("id","userId","action","entity","entityId","beforeJson","afterJson","ip","timestamp")
      VALUES (gen_random_uuid()::text,$1,'UPDATE_VENDOR_BANK_DETAILS','VendorBankAccount',$2,$3,$4,$5,CURRENT_TIMESTAMP)
    `, [
      req.user?.id ?? null, accountId,
      JSON.stringify(current.rowCount ? { bankName: current.rows[0].bankName, accountNoLast4: current.rows[0].accountNoLast4, ifsc: current.rows[0].ifsc } : null),
      JSON.stringify({ vendorId: req.params.id, bankHolder: data.bankHolder || null, bankName: data.bankName, accountNoLast4, ifsc: data.ifsc }),
      req.ip ?? null,
    ]);
    await client.query("COMMIT");
    return res.json({ id: accountId, accountNoLast4 });
  } catch (error) {
    await client.query("ROLLBACK");
    const message = error instanceof Error ? error.message : "Unable to update vendor bank details";
    return res.status(message.startsWith("This bank account") ? 409 : message === "Vendor not found" ? 404 : 400)
      .json({ error: message });
  } finally {
    client.release();
  }
});

async function openingPreview(poolOrClient: pg.Pool | pg.PoolClient, vendorId: string, asOfDate?: string) {
  const opening = (await poolOrClient.query(
    `SELECT "direction","amountPaise","asOfDate","note","id","state" FROM "OpeningBalance"
     WHERE "vendorId"=$1 AND "state"='ACTIVE' LIMIT 1`,
    [vendorId],
  )).rows[0];
  const totals = (await poolOrClient.query(
    `SELECT
      COALESCE((SELECT SUM(CASE WHEN "isReversal" THEN -"amountPaise" ELSE "amountPaise" END) FROM "BankTransfer" WHERE "vendorId"=$1 AND "state"!='REVERSED'),0) AS transfers,
      COALESCE((SELECT SUM(CASE WHEN entry."direction"='IN' THEN entry."amountPaise" ELSE -entry."amountPaise" END)
        FROM "BankEntry" entry WHERE entry."vendorId"=$1 AND entry."legacyBankTransferId" IS NULL AND entry."state"='POSTED'),0) AS "bankEntries",
      COALESCE((SELECT SUM(CASE WHEN "isReversal" THEN -"amountPaise" ELSE "amountPaise" END) FROM "CashReceipt" WHERE "vendorId"=$1 AND "state"!='REVERSED'),0) AS receipts,
      COALESCE((SELECT SUM(CASE WHEN "isReversal" THEN -1 ELSE 1 END * CASE WHEN "kind"='CASH_PAYMENT' THEN "amountPaise" ELSE 0 END) FROM "VendorLedgerEntry" WHERE "vendorId"=$1 AND "state"='POSTED'),0) AS "cashPayments",
      COALESCE((SELECT SUM(CASE WHEN "isReversal" THEN -1 ELSE 1 END * CASE WHEN "kind"='CASH_RETURN' THEN "amountPaise" ELSE 0 END) FROM "VendorLedgerEntry" WHERE "vendorId"=$1 AND "state"='POSTED'),0) AS "cashReturns",
      COALESCE((SELECT SUM(CASE WHEN "isReversal" THEN -1 ELSE 1 END * CASE WHEN "kind"='VENDOR_BILL' THEN "amountPaise" ELSE 0 END) FROM "VendorLedgerEntry" WHERE "vendorId"=$1 AND "state"='POSTED'),0) AS "vendorBills",
      (SELECT COUNT(*) FROM "BankTransfer" WHERE "vendorId"=$1 AND "state"!='REVERSED' AND ("date" AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata')::date<$2::date)
      + (SELECT COUNT(*) FROM "BankEntry" WHERE "vendorId"=$1 AND "legacyBankTransferId" IS NULL AND "state"='POSTED' AND "date"<$2::date)
      + (SELECT COUNT(*) FROM "CashReceipt" WHERE "vendorId"=$1 AND "state"!='REVERSED' AND ("date" AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata')::date<$2::date)
      + (SELECT COUNT(*) FROM "VendorLedgerEntry" WHERE "vendorId"=$1 AND "state"='POSTED' AND "date"::date<$2::date) AS "priorEntryCount"`,
    [vendorId, asOfDate ?? (opening ? businessDateFrom(opening.asOfDate) : businessDateNow())],
  )).rows[0];
  const signed = opening ? openingSignedPaise(opening.direction, BigInt(opening.amountPaise)) : 0n;
  const current = signed + BigInt(totals.receipts) + BigInt(totals.bankEntries ?? 0) + BigInt(totals.vendorBills) + BigInt(totals.cashReturns) - BigInt(totals.transfers) - BigInt(totals.cashPayments);
  return {
    active: opening ? {
      ...opening,
      amountPaise: BigInt(opening.amountPaise).toString(),
      asOfDate: businessDateFrom(opening.asOfDate),
    } : null,
    transfersSentPaise: BigInt(totals.transfers).toString(),
    bankReceivedPaise: BigInt(totals.bankEntries ?? 0).toString(),
    cashReceivedPaise: BigInt(totals.receipts).toString(),
    cashPaidPaise: BigInt(totals.cashPayments).toString(),
    cashReturnedPaise: BigInt(totals.cashReturns).toString(),
    vendorBillsPaise: BigInt(totals.vendorBills).toString(),
    currentBalancePaise: current.toString(),
    priorEntryCount: Number(totals.priorEntryCount),
  };
}

app.get("/vendors/:id/opening-balance", requireRole("OWNER", "CEO", "ACCOUNTS"), async (req, res) => {
  const asOfDate = req.query.asOfDate;
  if (asOfDate !== undefined && !isValidDateInput(asOfDate)) return res.status(400).json({ error: "Provide a valid as-of date." });
  res.json(await openingPreview(pool, Array.isArray(req.params.id) ? req.params.id[0] : req.params.id, typeof asOfDate === "string" ? asOfDate : undefined));
});

app.post("/vendors/:id/opening-balance", requireRole("OWNER", "ACCOUNTS"), async (req, res) => {
  const parsed = z.object({
    direction: z.enum(["TO_TAKE", "TO_PAY"]),
    amountPaise: z.number().int().nonnegative(),
    asOfDate: z.string().refine(isValidDateInput, "Invalid as-of date"),
    note: z.string().trim().optional(),
    idempotencyKey: z.string().uuid(),
  }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json(parsed.error.flatten());
  if (parsed.data.asOfDate > businessDateNow()) return res.status(400).json({ error: "Opening balance cannot be future dated" });
  const client = await pool.connect();
  try {
    const idem = await client.query(`SELECT * FROM "OpeningBalance" WHERE "idempotencyKey"=$1`, [parsed.data.idempotencyKey]);
    if (idem.rowCount) { client.release(); return res.status(200).json({ id: idem.rows[0].id, idempotent: true }); }
    await client.query("BEGIN");
    await assertDayOpen(client, parsed.data.amountPaise === 0 ? businessDateNow() : parsed.data.asOfDate);
    const vendorId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const old = (await client.query(`SELECT * FROM "OpeningBalance" WHERE "vendorId"=$1 AND "state"='ACTIVE' LIMIT 1`, [vendorId])).rows[0];
    if (parsed.data.amountPaise === 0) {
      if (!old) { await client.query("ROLLBACK"); return res.status(404).json({ error: "No active opening balance" }); }
      await client.query(`UPDATE "OpeningBalance" SET "state"='REVERSED' WHERE "id"=$1`, [old.id]);
      await client.query(
        `INSERT INTO "AuditLog" ("id","userId","action","entity","entityId","beforeJson","afterJson","ip","timestamp")
         VALUES (gen_random_uuid()::text,$1,'CLEAR_OPENING_BALANCE','OpeningBalance',$2,$3,$4,$5,CURRENT_TIMESTAMP)`,
        [req.user?.id ?? null, old.id, JSON.stringify(old), JSON.stringify({ ...old, state: "REVERSED" }), req.ip ?? null],
      );
      await client.query("COMMIT");
      return res.status(200).json({ reversedId: old.id, id: null });
    }
    const pending = await requiresOpeningApproval(client, parsed.data.asOfDate, parsed.data.amountPaise);
    const openingId = `opening-${randomUUID()}`;
    if (old) await client.query(`UPDATE "OpeningBalance" SET "state"='REVERSED' WHERE "id"=$1`, [old.id]);
    await client.query(
      `INSERT INTO "OpeningBalance" ("id","vendorId","direction","amountPaise","asOfDate","note","state","reversesId","createdById","idempotencyKey","createdAt")
       VALUES ($1,$2,$3,$4,$5::date,$6,$7::"OpeningBalanceState",$8,$9,$10,CURRENT_TIMESTAMP)`,
      [openingId, vendorId, parsed.data.direction, parsed.data.amountPaise.toString(), parsed.data.asOfDate, parsed.data.note ?? null, pending ? "PENDING_APPROVAL" : "ACTIVE", old?.id ?? null, req.user?.id ?? null, parsed.data.idempotencyKey],
    );
    await client.query(
      `INSERT INTO "AuditLog" ("id","userId","action","entity","entityId","beforeJson","afterJson","ip","timestamp")
       VALUES (gen_random_uuid()::text,$1,'SET_OPENING_BALANCE','OpeningBalance',$2,$3,$4,$5,CURRENT_TIMESTAMP)`,
      [req.user?.id ?? null, openingId, JSON.stringify(old ?? null), JSON.stringify({
        vendorId,
        direction: parsed.data.direction,
        amountPaise: parsed.data.amountPaise,
        asOfDate: parsed.data.asOfDate,
        note: parsed.data.note ?? null,
        state: pending ? "PENDING_APPROVAL" : "ACTIVE",
      }), req.ip ?? null],
    );
    await client.query("COMMIT");
    res.status(pending ? 202 : 200).json({ id: openingId, state: pending ? "PENDING_APPROVAL" : "ACTIVE" });
  } catch (error: any) {
    await client.query("ROLLBACK");
    res.status(isMoneyConflict(error) ? 409 : 400).json({ error: error.message });
  } finally {
    client.release();
  }
});

app.post("/opening-balances/:id/reverse", requireRole("OWNER", "ACCOUNTS"), async (req, res) => {
  const parsed = z.object({ idempotencyKey: z.string().uuid(), reason: z.string().optional() }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json(parsed.error.flatten());
  const openingId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const current = await client.query(
      `SELECT "state","amountPaise","direction","asOfDate","vendorId","custodyId"
       FROM "OpeningBalance" WHERE "id"=$1 FOR UPDATE`,
      [openingId],
    );
    await assertDayOpen(client, businessDateNow());
    if (!current.rowCount || current.rows[0].state === "REVERSED") {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Opening balance not found or already reversed" });
    }
    const result = await client.query(`UPDATE "OpeningBalance" SET "state"='REVERSED' WHERE "id"=$1 AND "state"!='REVERSED' RETURNING "state"`, [openingId]);
    if (!result.rowCount) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Opening balance not found or already reversed" });
    }
    await audit(req.user?.id, "REVERSE_OPENING_BALANCE", "OpeningBalance", openingId, {
      state: current.rows[0].state,
      amountPaise: String(current.rows[0].amountPaise),
      direction: current.rows[0].direction,
      asOfDate: current.rows[0].asOfDate,
      vendorId: current.rows[0].vendorId,
      custodyId: current.rows[0].custodyId,
    }, {
      state: "REVERSED",
      reason: parsed.data.reason ?? null,
    }, req.ip, client);
    await client.query("COMMIT");
    res.json({ id: openingId, state: "REVERSED" });
  } catch (error) {
    await client.query("ROLLBACK");
    res.status(isMoneyConflict(error) ? 409 : 400).json({ error: error instanceof Error ? error.message : "Unable to reverse opening balance" });
  } finally {
    client.release();
  }
});

app.post("/opening-balances/:id/approve", requireRole("OWNER"), async (req, res) => {
  const parsed = z.object({ idempotencyKey: z.string().uuid() }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json(parsed.error.flatten());
  const openingId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const pending = await client.query(
      `SELECT "id","asOfDate","custodyId","direction","amountPaise","note" FROM "OpeningBalance" WHERE "id"=$1 AND "state"='PENDING_APPROVAL' FOR UPDATE`,
      [openingId],
    );
    if (!pending.rowCount) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Pending opening balance not found" });
    }
    await assertDayOpen(client, businessDateFrom(pending.rows[0].asOfDate));
    const result = await client.query(`UPDATE "OpeningBalance" SET "state"='ACTIVE',"approvedById"=$2 WHERE "id"=$1 AND "state"='PENDING_APPROVAL' RETURNING "state","amountPaise","direction","asOfDate","vendorId","custodyId","approvedById"`, [openingId, req.user?.id]);
    if (!result.rowCount) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Pending opening balance not found" });
    }
    if (pending.rows[0].custodyId) {
      const custody = await client.query(`SELECT "name" FROM "CustodyAccount" WHERE "id"=$1`, [pending.rows[0].custodyId]);
      if (custody.rowCount && /home|office/i.test(custody.rows[0].name)) {
        if (pending.rows[0].direction !== "TO_TAKE") {
          throw new MoneyConflictError("TO_PAY opening balances cannot be posted to Home or Office cash ledgers");
        }
        await lockCustodyAccounts(client, [pending.rows[0].custodyId]);
        const accountId = await shadowAccountForCustody(client, pending.rows[0].custodyId);
        const lotId = `cash-lot-opening-${openingId}`;
        const amountPaise = BigInt(pending.rows[0].amountPaise);
        const effectiveDate = businessDateFrom(pending.rows[0].asOfDate);
        await client.query(`
          INSERT INTO "CustodyEntry" (
            "id","custodyId","direction","amountPaise","reason","linkedRecord","date","createdAt","updatedAt"
          ) VALUES ($1,$2,'in',$3,'opening',$4,$5::date,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
        `, [`entry-${randomUUID()}`, pending.rows[0].custodyId, amountPaise.toString(), openingId, effectiveDate]);
        await createCashLot(client, {
          id: lotId,
          sourceType: "OPENING",
          sourceId: openingId,
          sourceDate: effectiveDate,
          amountPaise,
          attributionState: "ATTRIBUTED",
          createdById: req.user?.id ?? null,
        });
        await postCashMovement(client, {
          id: `cash-movement-opening-${openingId}`,
          type: "OPENING",
          effectiveDate,
          toAccountId: accountId,
          sourceType: "OPENING_BALANCE",
          sourceId: openingId,
          amountPaise,
          purpose: pending.rows[0].note ?? "Opening balance",
          userId: req.user?.id ?? null,
          idempotencyKey: `opening:${openingId}`,
          incoming: [{ lotId, amountPaise }],
          eventState: "ACKNOWLEDGED",
        });
        await assertCashLedgerBalancesMatchLegacy(client, [pending.rows[0].custodyId]);
      }
    }
    await audit(req.user?.id, "APPROVE_OPENING_BALANCE", "OpeningBalance", openingId, {
      state: "PENDING_APPROVAL",
      amountPaise: String(result.rows[0].amountPaise),
      direction: result.rows[0].direction,
      asOfDate: result.rows[0].asOfDate,
      vendorId: result.rows[0].vendorId,
      custodyId: result.rows[0].custodyId,
    }, {
      state: "ACTIVE",
      approvedById: result.rows[0].approvedById,
    }, req.ip, client);
    await client.query("COMMIT");
    res.json({ id: openingId, state: "ACTIVE" });
  } catch (error) {
    await client.query("ROLLBACK");
    res.status(isMoneyConflict(error) ? 409 : 400).json({ error: error instanceof Error ? error.message : "Unable to approve opening balance" });
  } finally {
    client.release();
  }
});

app.get("/vendors/:id/ledger", requireRole("OWNER", "CEO", "ACCOUNTS"), async (req, res) => {
  const vendor = (await pool.query(`
    SELECT v."id",v."displayName" AS name,v."status",account."accountNoLast4",v."phone",v."legalName" AS "bankHolder",account."bankName",account."ifsc"
    FROM "Vendor" v
    LEFT JOIN LATERAL (
      SELECT a."accountNoLast4",a."bankName",a."ifsc" FROM "VendorBankAccount" a
      WHERE a."vendorId"=v."id" AND a."active"=true
      ORDER BY a."isDefault" DESC,a."createdAt" LIMIT 1
    ) account ON true
    WHERE v."id"=$1
  `, [req.params.id])).rows[0];
  if (!vendor) return res.status(404).json({ error: "Vendor not found" });
  const transfers = await pool.query(`
    SELECT entry."id",entry."date",entry."amountPaise",entry."utr",entry."purpose",entry."state",
      entry."isReversal",entry."reversesId",entry."createdAt",reversal."state" AS "reversalState"
    FROM "BankTransfer" entry
    LEFT JOIN LATERAL (
      SELECT "state" FROM "Reversal"
      WHERE "entityType"='BankTransfer' AND "entityId"=entry."id"
      ORDER BY "createdAt" DESC,"id" DESC LIMIT 1
    ) reversal ON true
    WHERE entry."vendorId"=$1 ORDER BY entry."date",entry."createdAt"
  `, [req.params.id]);
  const receipts = await pool.query(`
    SELECT entry."id",entry."date",entry."amountPaise",entry."receivedBy",entry."purpose",entry."state",
      entry."isReversal",entry."reversesId",entry."createdAt",reversal."state" AS "reversalState"
    FROM "CashReceipt" entry
    LEFT JOIN LATERAL (
      SELECT "state" FROM "Reversal"
      WHERE "entityType"='CashReceipt' AND "entityId"=entry."id"
      ORDER BY "createdAt" DESC,"id" DESC LIMIT 1
    ) reversal ON true
    WHERE entry."vendorId"=$1 ORDER BY entry."date",entry."createdAt"
  `, [req.params.id]);
  const manualEntries = await pool.query(`
    SELECT entry."id",entry."date",entry."amountPaise",entry."kind",entry."state",
      entry."isReversal",entry."reference",entry."note",entry."reversesId",entry."createdAt",
      reversal."state" AS "reversalState"
    FROM "VendorLedgerEntry" entry
    LEFT JOIN LATERAL (
      SELECT "state" FROM "Reversal"
      WHERE "entityType"='VendorLedgerEntry' AND "entityId"=entry."id"
      ORDER BY "createdAt" DESC,"id" DESC LIMIT 1
    ) reversal ON true
    WHERE entry."vendorId"=$1 ORDER BY entry."date",entry."createdAt"
  `, [req.params.id]);
  const bankEntries = await pool.query(`
    SELECT entry."id",entry."date",entry."amountPaise",entry."direction",entry."utr",entry."purpose",
      entry."state",entry."reversesId",entry."createdAt",
      (entry."reversesId" IS NOT NULL) AS "isReversal",reversal."state" AS "reversalState"
    FROM "BankEntry" entry
    LEFT JOIN LATERAL (
      SELECT "state" FROM "Reversal"
      WHERE "entityType"='BankEntry' AND "entityId"=entry."id"
      ORDER BY "createdAt" DESC,"id" DESC LIMIT 1
    ) reversal ON true
    WHERE entry."vendorId"=$1 AND entry."legacyBankTransferId" IS NULL
    ORDER BY entry."date",entry."createdAt"
  `, [req.params.id]);
  const lines = [
    ...bankEntries.rows.map((row: any) => ({ ...row, amountPaise: BigInt(row.amountPaise).toString(), type: "BANK_ENTRY" })),
    ...transfers.rows.map((row: any) => ({ ...row, amountPaise: BigInt(row.amountPaise).toString(), type: "TRANSFER" })),
    ...receipts.rows.map((row: any) => ({ ...row, amountPaise: BigInt(row.amountPaise).toString(), type: "RECEIPT" })),
    ...manualEntries.rows.map((row: any) => ({ ...row, amountPaise: BigInt(row.amountPaise).toString(), type: row.kind })),
  ].sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());
  const opening = (await pool.query(`SELECT "id","direction","amountPaise","asOfDate","note" FROM "OpeningBalance" WHERE "vendorId"=$1 AND "state"='ACTIVE' LIMIT 1`, [req.params.id])).rows[0];
  const openingSigned = opening ? openingSignedPaise(opening.direction, BigInt(opening.amountPaise)) : 0n;
  let running = openingSigned;
  const openingLine = opening ? [{
    id: opening.id,
    type: "OPENING",
    date: opening.asOfDate,
    amountPaise: BigInt(opening.amountPaise).toString(),
    signedPaise: openingSigned.toString(),
    direction: opening.direction,
    note: opening.note,
    utr: "Opening balance b/f",
    runningPaise: running.toString(),
    statusText: describeVendorBalance(running),
  }] : [];
  const ledger = lines.map((line) => {
    if (line.type === "BANK_ENTRY" && line.state !== "REVERSED") {
      running += line.direction === "IN" ? BigInt(line.amountPaise) : -BigInt(line.amountPaise);
    } else if (!line.isReversal && line.state !== "REVERSED") {
      running += line.type === "TRANSFER" || line.type === "CASH_PAYMENT" ? -BigInt(line.amountPaise) : BigInt(line.amountPaise);
    } else if (line.isReversal && line.state !== "REVERSED") {
      running += line.type === "TRANSFER" || line.type === "CASH_PAYMENT" ? BigInt(line.amountPaise) : -BigInt(line.amountPaise);
    }
    return { ...line, runningPaise: running.toString(), statusText: describeVendorBalance(running) };
  });
  const allLines = [...openingLine, ...ledger];
  const sumActive = (type: string) => lines
    .filter((line) => line.type === type && line.state !== "REVERSED")
    .reduce((sum, line) => sum + BigInt(line.amountPaise) * (
      type === "BANK_ENTRY" ? (line.direction === "IN" ? 1n : -1n) : (line.isReversal ? -1n : 1n)
    ), 0n);
  res.json({
    vendor: { ...vendor, statusText: describeVendorBalance(running) },
    lines: allLines,
    runningPaise: running.toString(),
    summary: {
      balancePaise: running.toString(),
      cashPaidPaise: sumActive("CASH_PAYMENT").toString(),
      cashReturnedPaise: sumActive("CASH_RETURN").toString(),
      bankPaidPaise: sumActive("TRANSFER").toString(),
      bankReceivedPaise: sumActive("BANK_ENTRY").toString(),
      vendorBillsPaise: sumActive("VENDOR_BILL").toString(),
      cashReceivedPaise: sumActive("RECEIPT").toString(),
    },
  });
});

app.get("/reports/vendor-statement", requireRole("OWNER", "CEO", "ACCOUNTS"), async (req, res) => {
  const parsed = z.object({
    vendorId: z.string().trim().min(1).max(200),
    from: z.string().refine(isValidDateInput, "Invalid start date").optional(),
    to: z.string().refine(isValidDateInput, "Invalid end date").optional(),
    format: z.enum(["csv", "xlsx"]).default("csv"),
  }).refine((value) => !value.from || !value.to || value.from <= value.to, "Start date must not be after end date").safeParse(req.query);
  if (!parsed.success) return res.status(400).json(parsed.error.flatten());
  const { vendorId, from, to, format } = parsed.data;
  const vendor = await pool.query(`SELECT "displayName" FROM "Vendor" WHERE "id"=$1`, [vendorId]);
  if (!vendor.rowCount) return res.status(404).json({ error: "Vendor not found." });
  const opening = await pool.query(`
    SELECT "direction","amountPaise"::text,"asOfDate"::text
    FROM "OpeningBalance" WHERE "vendorId"=$1 AND "state"='ACTIVE' LIMIT 1
  `, [vendorId]);
  const openingSigned = opening.rowCount
    ? openingSignedPaise(opening.rows[0].direction, BigInt(opening.rows[0].amountPaise))
    : 0n;
  const entries = await pool.query(`
    SELECT * FROM (
      SELECT "id","vendorId","date"::date AS "date","amountPaise"::text,'TRANSFER'::text AS "type",'OUT'::text AS "direction",
        "utr" AS "reference","state"::text AS "state","isReversal","purpose","createdAt"
      FROM "BankTransfer" WHERE "vendorId"=$1
      UNION ALL
      SELECT "id","vendorId","date"::date,"amountPaise"::text,'RECEIPT'::text,'IN'::text,
        "receivedBy","state"::text,"isReversal","purpose","createdAt"
      FROM "CashReceipt" WHERE "vendorId"=$1
      UNION ALL
      SELECT "id","vendorId","date"::date,"amountPaise"::text,"kind"::text,
        CASE WHEN "kind"='CASH_PAYMENT' THEN 'OUT' ELSE 'IN' END::text,
        COALESCE("reference","note"),"state"::text,"isReversal",COALESCE("note","reference"),"createdAt"
      FROM "VendorLedgerEntry" WHERE "vendorId"=$1
      UNION ALL
      SELECT "id","vendorId","date"::date,"amountPaise"::text,'BANK_ENTRY'::text,"direction"::text,
        "utr","state"::text,("reversesId" IS NOT NULL),"purpose","createdAt"
      FROM "BankEntry" WHERE "vendorId"=$1 AND "legacyBankTransferId" IS NULL
    ) entries
    ORDER BY "date","createdAt","id"
  `, [vendorId]);
  let running = openingSigned;
  let openingPaise: bigint | undefined;
  const rows: Array<Array<string | number>> = [];
  for (const entry of entries.rows) {
    const date = String(entry.date).slice(0, 10);
    if (from && date < from) {
      running += statementDelta(entry);
      continue;
    }
    if (to && date > to) break;
    if (openingPaise === undefined) openingPaise = running;
    const delta = statementDelta(entry);
    running += delta;
    rows.push([
      date,
      entry.type,
      entry.direction,
      entry.reference ?? "",
      String(entry.amountPaise),
      delta.toString(),
      running.toString(),
      entry.state,
      entry.purpose ?? "",
    ]);
  }
  openingPaise ??= running;
  const reportRows: Array<Array<string | number>> = [
    [from ?? "", "BALANCE_FORWARD", "", "", "0", "0", openingPaise.toString(), "", ""],
    ...rows,
    [to ?? "", "CLOSING_BALANCE", "", "", "0", "0", running.toString(), "", ""],
  ];
  return sendTabularReport(
    res,
    "swift-vendor-statement",
    format,
    ["Date", "Type", "Direction", "Reference", "Amount (paise)", "Signed change (paise)", "Running balance (paise)", "State", "Purpose"],
    reportRows,
  );
});

function statementDelta(entry: {
  amountPaise: string;
  type: string;
  direction: string;
  isReversal: boolean;
  state: string;
}) {
  if (entry.state === "REVERSED") return 0n;
  const amount = BigInt(entry.amountPaise);
  if (entry.type === "BANK_ENTRY") return entry.direction === "IN" ? amount : -amount;
  const outgoing = entry.type === "TRANSFER" || entry.type === "CASH_PAYMENT";
  const delta = outgoing ? -amount : amount;
  return entry.isReversal ? -delta : delta;
}

app.get("/reports/reconciliation", requireRole("OWNER", "CEO", "ACCOUNTS"), async (req, res) => {
  const parsed = z.object({
    from: z.string().refine(isValidDateInput, "Invalid start date").optional(),
    to: z.string().refine(isValidDateInput, "Invalid end date").optional(),
    format: z.enum(["csv", "xlsx"]).default("csv"),
  }).refine((value) => !value.from || !value.to || value.from <= value.to, "Start date must not be after end date").safeParse(req.query);
  if (!parsed.success) return res.status(400).json(parsed.error.flatten());
  const { from, to, format } = parsed.data;
  const result = await pool.query(`
    SELECT * FROM (
      SELECT 'BANK'::text AS "side",vendor."displayName" AS "vendorName",entry."direction"::text AS "direction",
        'BANK_ENTRY'::text AS "entryType",entry."date"::date AS "date",entry."utr" AS "reference",
        entry."amountPaise"::text AS "amountPaise",COALESCE(matches."matchedPaise",0)::text AS "matchedPaise",
        (entry."amountPaise"-COALESCE(matches."matchedPaise",0))::text AS "pendingPaise",
        (CURRENT_DATE-entry."date"::date)::int AS "ageDays",entry."id" AS "entryId"
      FROM "BankEntry" entry JOIN "Vendor" vendor ON vendor."id"=entry."vendorId"
      LEFT JOIN LATERAL (
        SELECT SUM(match."amountPaise") AS "matchedPaise"
        FROM "ExchangeMatch" match
        WHERE match."bankEntryId"=entry."id" AND match."reversesId" IS NULL
          AND NOT EXISTS (SELECT 1 FROM "ExchangeMatch" reversal WHERE reversal."reversesId"=match."id")
      ) matches ON true
      WHERE entry."state"='POSTED' AND entry."reversesId" IS NULL
        AND ($1::date IS NULL OR entry."date">=$1::date) AND ($2::date IS NULL OR entry."date"<=$2::date)
        AND entry."amountPaise">COALESCE(matches."matchedPaise",0)
      UNION ALL
      SELECT 'CASH',vendor."displayName",'OUT','CASH_RECEIPT',cash."date"::date,
        COALESCE(NULLIF(cash."receivedBy",''),cash."purpose"),cash."amountPaise"::text,
        COALESCE(matches."matchedPaise",0)::text,(cash."amountPaise"-COALESCE(matches."matchedPaise",0))::text,
        (CURRENT_DATE-cash."date"::date)::int,cash."id"
      FROM "CashReceipt" cash JOIN "Vendor" vendor ON vendor."id"=cash."vendorId"
      LEFT JOIN LATERAL (
        SELECT SUM(match."amountPaise") AS "matchedPaise"
        FROM "ExchangeMatch" match
        WHERE match."cashReceiptId"=cash."id" AND match."reversesId" IS NULL
          AND NOT EXISTS (SELECT 1 FROM "ExchangeMatch" reversal WHERE reversal."reversesId"=match."id")
      ) matches ON true
      WHERE cash."state"<>'REVERSED' AND cash."isReversal"=false
        AND ($1::date IS NULL OR cash."date">=$1::date) AND ($2::date IS NULL OR cash."date"<=$2::date)
        AND cash."amountPaise">COALESCE(matches."matchedPaise",0)
      UNION ALL
      SELECT 'CASH',vendor."displayName",'IN','CASH_PAYMENT',movement."effectiveDate"::date,
        COALESCE(NULLIF(movement."purpose",''),movement."id"),movement."amountPaise"::text,
        COALESCE(matches."matchedPaise",0)::text,(movement."amountPaise"-COALESCE(matches."matchedPaise",0))::text,
        (CURRENT_DATE-movement."effectiveDate")::int,movement."id"
      FROM "CashMovement" movement JOIN "Vendor" vendor ON vendor."id"=movement."vendorId"
      LEFT JOIN LATERAL (
        SELECT SUM(match."amountPaise") AS "matchedPaise"
        FROM "ExchangeMatch" match
        WHERE match."cashMovementId"=movement."id" AND match."reversesId" IS NULL
          AND NOT EXISTS (SELECT 1 FROM "ExchangeMatch" reversal WHERE reversal."reversesId"=match."id")
      ) matches ON true
      WHERE movement."type"='PAYMENT' AND movement."reversesId" IS NULL
        AND NOT EXISTS (SELECT 1 FROM "CashMovement" reversal WHERE reversal."reversesId"=movement."id")
        AND ($1::date IS NULL OR movement."effectiveDate">=$1::date) AND ($2::date IS NULL OR movement."effectiveDate"<=$2::date)
        AND movement."amountPaise">COALESCE(matches."matchedPaise",0)
    ) reconciliation
    ORDER BY "date","vendorName","entryId"
  `, [from ?? null, to ?? null]);
  const rows = result.rows.map((row) => [
    row.side, row.vendorName, row.direction, row.entryType, String(row.date).slice(0, 10), row.reference ?? "",
    String(row.amountPaise), String(row.matchedPaise), String(row.pendingPaise), Number(row.ageDays), row.entryId,
  ]);
  return sendTabularReport(
    res,
    "swift-reconciliation",
    format,
    ["Side", "Vendor", "Direction", "Entry type", "Date", "Reference", "Amount (paise)", "Matched (paise)", "Pending (paise)", "Age (days)", "Entry ID"],
    rows,
  );
});

const transferSchema = z.object({ vendorId: z.string(), date: z.string().refine(isValidDateInput, "Invalid date"), amountPaise: z.number().int().positive(), utr: z.string().trim().min(6), bankAccountId: z.string().min(1).optional(), purpose: z.string().min(1), invoiceNo: z.string().optional(), idempotencyKey: z.string().uuid() });
app.post("/transfers", requireRole("OWNER", "ACCOUNTS"), async (req, res) => {
  const parsed = transferSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json(parsed.error.flatten());
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`idempotency:BankTransfer:${parsed.data.idempotencyKey}`]);
    const previous = await client.query(`SELECT "id" FROM "BankTransfer" WHERE "idempotencyKey"=$1`, [parsed.data.idempotencyKey]);
    if (previous.rowCount) {
      await client.query("COMMIT");
      return res.status(200).json({ id: previous.rows[0].id, idempotent: true });
    }
    await assertDayOpen(client, parsed.data.date);
    const duplicate = await client.query(`
      SELECT "id" FROM "BankTransfer"
      WHERE upper(regexp_replace(btrim("utr"), '[[:space:]]+', '', 'g'))=$1
        AND "isReversal"=false
      LIMIT 1
    `, [normalizeUtr(parsed.data.utr)]);
    if (duplicate.rowCount) throw new MoneyConflictError("Duplicate UTR");
    const vendor = await client.query(`
      SELECT v."status",account."id" AS "vendorBankAccountId"
      FROM "Vendor" v
      LEFT JOIN LATERAL (
        SELECT a."id" FROM "VendorBankAccount" a
        WHERE a."vendorId"=v."id" AND a."active"=true
        ORDER BY a."isDefault" DESC,a."createdAt" LIMIT 1
      ) account ON true
      WHERE v."id"=$1
    `, [parsed.data.vendorId]);
    if (!vendor.rowCount) throw new Error("Vendor not found");
    if (vendor.rows[0].status === "DISPUTED" || vendor.rows[0].status === "BLOCKED") throw new Error("Vendor is disputed or blocked");
    if (vendor.rows[0].status === "NEEDS_REVIEW") throw new Error("Vendor must be reviewed before transfers");
    if (parsed.data.bankAccountId) {
      const bankAccount = await client.query(`SELECT "id" FROM "BankAccount" WHERE "id"=$1 AND "active"=true`, [parsed.data.bankAccountId]);
      if (!bankAccount.rowCount) throw new Error("Company bank account not found or inactive");
    }
    const id = `transfer-${randomUUID()}`;
    await client.query(`INSERT INTO "BankTransfer" ("id","vendorId","vendorBankAccountId","bankAccountId","userId","date","amountPaise","utr","purpose","invoiceNo","state","idempotencyKey","createdAt","updatedAt") VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'POSTED',$11,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
      [id, parsed.data.vendorId, vendor.rows[0].vendorBankAccountId ?? null, parsed.data.bankAccountId ?? null, req.user?.id ?? "seed-owner", parsed.data.date, parsed.data.amountPaise, parsed.data.utr, parsed.data.purpose, parsed.data.invoiceNo ?? null, parsed.data.idempotencyKey]);
    await audit(req.user?.id, "CREATE_TRANSFER", "BankTransfer", id, null, parsed.data, req.ip, client);
    await client.query("COMMIT");
    res.status(201).json({ id });
  } catch (error: any) {
    await client.query("ROLLBACK");
    res.status(isMoneyConflict(error) || error.code === "23505" ? 409 : 400).json({ error: error.message });
  } finally { client.release(); }
});

const receiptSchema = z.object({
  vendorId: z.string(),
  date: z.string().refine(isValidDateInput, "Invalid date"),
  amountPaise: z.number().int().positive(),
  receivedBy: z.string().min(1),
  purpose: z.string().min(1),
  idempotencyKey: z.string().uuid(),
  distributions: z.array(z.object({
    custodyId: z.string(),
    amountPaise: z.number().int().positive(),
    handedTo: z.string().min(1),
  })).optional(),
}).refine(
  (receipt) => !receipt.distributions
    || new Set(receipt.distributions.map((distribution) => distribution.custodyId)).size === receipt.distributions.length,
  "Each custody account may appear only once",
);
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
    const previous = await client.query(`SELECT "id" FROM "CashReceipt" WHERE "idempotencyKey"=$1`, [parsed.data.idempotencyKey]);
    if (previous.rowCount) {
      await client.query("COMMIT");
      return res.status(200).json({ id: previous.rows[0].id, idempotent: true });
    }
    await assertDayOpen(client, parsed.data.date);
    const custodyIds = parsed.data.distributions?.map((distribution) => distribution.custodyId) ?? [];
    await lockCustodyAccounts(client, [...custodyIds, "cash-pool"]);
    if (custodyIds.length) {
      const custodyAccounts = await client.query(
        `SELECT "id" FROM "CustodyAccount" WHERE "id"=ANY($1::text[]) AND "active"=true`,
        [custodyIds],
      );
      if (custodyAccounts.rowCount !== custodyIds.length) throw new Error("A custody account was not found or is inactive");
    }
    const status = parsed.data.distributions?.length && distributionRemainder(parsed.data.amountPaise, parsed.data.distributions.map((d) => d.amountPaise)) === 0n ? "FULLY_DISTRIBUTED" : "PARTLY_DISTRIBUTED";
    const id = `receipt-${randomUUID()}`;
    await client.query(`INSERT INTO "CashReceipt" ("id","vendorId","userId","date","amountPaise","receivedBy","purpose","state","idempotencyKey","createdAt","updatedAt") VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
      [id, parsed.data.vendorId, req.user?.id ?? "seed-owner", parsed.data.date, parsed.data.amountPaise, parsed.data.receivedBy, parsed.data.purpose, status, parsed.data.idempotencyKey]);
    const lotId = `cash-lot-receipt-${id}`;
    const poolAccountId = await shadowPoolAccount(client);
    await createCashLot(client, {
      id: lotId,
      sourceType: "RECEIPT",
      sourceId: id,
      sourceDate: parsed.data.date,
      amountPaise: BigInt(parsed.data.amountPaise),
      attributionState: "ATTRIBUTED",
      vendorId: parsed.data.vendorId,
      createdById: req.user?.id ?? null,
    });
    await postCashMovement(client, {
      id: `cash-movement-receipt-${id}`,
      type: "RECEIPT",
      effectiveDate: parsed.data.date,
      toAccountId: poolAccountId,
      vendorId: parsed.data.vendorId,
      sourceType: "CASH_RECEIPT",
      sourceId: id,
      amountPaise: BigInt(parsed.data.amountPaise),
      vendorDeltaPaise: BigInt(parsed.data.amountPaise),
      purpose: parsed.data.purpose,
      userId: req.user?.id ?? null,
      idempotencyKey: `receipt:${parsed.data.idempotencyKey}`,
      incoming: [{ lotId, amountPaise: BigInt(parsed.data.amountPaise) }],
      eventState: "ACKNOWLEDGED",
    });
    for (const distribution of parsed.data.distributions ?? []) {
      const distributionId = `dist-${randomUUID()}`;
      await client.query(`INSERT INTO "CashDistribution" ("id","receiptId","custodyId","amountPaise","date","handedTo","acknowledgement","acknowledged","state","idempotencyKey","createdAt","updatedAt") VALUES ($1,$2,$3,$4,$5,$6,$7,true,'ACKNOWLEDGED',$8,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
        [distributionId, id, distribution.custodyId, distribution.amountPaise, parsed.data.date, distribution.handedTo, distribution.handedTo, randomUUID()]);
      const accountId = await shadowAccountForCustody(client, distribution.custodyId);
      const allocation = { lotId, amountPaise: BigInt(distribution.amountPaise) };
      await postCashMovement(client, {
        id: `cash-movement-distribution-${distributionId}`,
        type: "ALLOCATE",
        effectiveDate: parsed.data.date,
        fromAccountId: poolAccountId,
        toAccountId: accountId,
        vendorId: parsed.data.vendorId,
        sourceType: "CASH_DISTRIBUTION",
        sourceId: distributionId,
        amountPaise: allocation.amountPaise,
        purpose: "Receipt distribution",
        counterpartySnapshot: distribution.handedTo,
        userId: req.user?.id ?? null,
        idempotencyKey: `distribution:${distributionId}`,
        out: [allocation],
        incoming: [allocation],
        eventState: "ACKNOWLEDGED",
      });
    }
    if (custodyIds.length) await assertCashLedgerBalancesMatchLegacy(client, custodyIds);
    await audit(req.user?.id, "CREATE_RECEIPT", "CashReceipt", id, null, {
      ...parsed.data,
      creditedToCustody: (parsed.data.distributions ?? []).map(({ custodyId, amountPaise }) => ({ custodyId, amountPaise })),
    }, req.ip, client);
    await client.query("COMMIT");
    res.status(201).json({ id });
  } catch (error: any) {
    await client.query("ROLLBACK");
    res.status(isMoneyConflict(error) ? 409 : 400).json({ error: error.message });
  } finally { client.release(); }
});

const vendorEntrySchema = z.object({
  vendorId: z.string().min(1),
  kind: z.enum(["CASH_PAYMENT", "VENDOR_BILL"]),
  date: z.string().refine(isValidDateInput, "Invalid date"),
  amountPaise: z.number().int().positive(),
  custodyId: z.string().min(1).optional(),
  reference: z.string().trim().max(120).optional(),
  note: z.string().trim().max(500).optional(),
  idempotencyKey: z.string().uuid(),
}).refine((entry) => entry.kind !== "CASH_PAYMENT" || Boolean(entry.custodyId), "Select a cash account for cash payments")
  .refine((entry) => entry.kind !== "VENDOR_BILL" || !entry.custodyId, "Vendor bills cannot use a cash account");

app.post("/vendor-entries", requireRole("OWNER", "ACCOUNTS"), async (req, res) => {
  const parsed = vendorEntrySchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json(parsed.error.flatten());
  const data = parsed.data;
  if (data.kind === "CASH_PAYMENT" && data.date > businessDateNow()) {
    return res.status(400).json({ error: "Cash payments cannot be future dated" });
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `SELECT pg_advisory_xact_lock(hashtext($1))`,
      [`idempotency:CashReturn:${parsed.data.idempotencyKey}`],
    );
    const previous = await client.query(
      `SELECT "id" FROM "VendorLedgerEntry" WHERE "idempotencyKey"=$1`,
      [data.idempotencyKey],
    );
    if (previous.rowCount) {
      await client.query("COMMIT");
      return res.status(200).json({ id: previous.rows[0].id, replayed: true });
    }
    await assertDayOpen(client, data.date);
    const vendor = await client.query(`SELECT "status","displayName" FROM "Vendor" WHERE "id"=$1`, [data.vendorId]);
    if (!vendor.rowCount) throw new Error("Vendor not found");
    if (data.kind === "CASH_PAYMENT") {
      if (["DISPUTED", "BLOCKED"].includes(vendor.rows[0].status)) throw new Error("Vendor is disputed or blocked");
      if (vendor.rows[0].status === "NEEDS_REVIEW") throw new Error("Vendor must be reviewed before payments");
      const custodyId = data.custodyId;
      if (!custodyId) throw new Error("Select a cash account for cash payments");
      await lockCustodyAccounts(client, [custodyId]);
      const custody = await client.query(
        `SELECT "id" FROM "CustodyAccount" WHERE "id"=$1 AND "active"=true`,
        [custodyId],
      );
      if (!custody.rowCount) throw new Error("Cash account not found or inactive");
      await assertCustodyBalanceAfterOutflow(client, custodyId, data.date, BigInt(data.amountPaise));
    }
    const id = `vendor-entry-${randomUUID()}`;
    await client.query(`
      INSERT INTO "VendorLedgerEntry" (
        "id","vendorId","custodyId","userId","kind","state","amountPaise","date",
        "reference","note","idempotencyKey","createdAt"
      ) VALUES ($1,$2,$3,$4,$5,'POSTED',$6,$7::date,$8,$9,$10,CURRENT_TIMESTAMP)
    `, [
      id, data.vendorId, data.kind === "CASH_PAYMENT" ? data.custodyId : null,
      req.user?.id ?? "seed-owner", data.kind, data.amountPaise, data.date,
      data.reference || null, data.note || null, data.idempotencyKey,
    ]);
    if (data.kind === "CASH_PAYMENT") {
      const custodyId = data.custodyId;
      if (!custodyId) throw new Error("Select a cash account for cash payments");
      await client.query(`
        INSERT INTO "CustodyEntry" (
          "id","custodyId","direction","amountPaise","reason","linkedRecord","counterparty","purpose","note","date","createdAt","updatedAt"
        ) VALUES ($1,$2,'out',$3,'vendor-cash-payment',$4,$5,'Cash payment to vendor',$6,$7::date,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
      `, [`entry-${randomUUID()}`, custodyId, data.amountPaise, id, vendor.rows[0].displayName, data.note ?? null, data.date]);
      const accountId = await shadowAccountForCustody(client, custodyId);
      const allocations = await allocateCashLots(client, accountId, data.date, BigInt(data.amountPaise));
      await postCashMovement(client, {
          id: `cash-movement-vendor-payment-${id}`,
          type: "PAYMENT",
          effectiveDate: data.date,
          fromAccountId: accountId,
          vendorId: data.vendorId,
          sourceType: "VENDOR_LEDGER_ENTRY",
          sourceId: id,
          amountPaise: BigInt(data.amountPaise),
          vendorDeltaPaise: -BigInt(data.amountPaise),
          purpose: "Cash payment to vendor",
          counterpartySnapshot: vendor.rows[0].displayName,
          userId: req.user?.id ?? null,
          idempotencyKey: `vendor-payment:${data.idempotencyKey}`,
          out: allocations,
          eventState: "ACKNOWLEDGED",
      });
      await assertCashLedgerBalancesMatchLegacy(client, [custodyId]);
    }
    await client.query(`
      INSERT INTO "AuditLog" ("id","userId","action","entity","entityId","afterJson","ip","timestamp")
      VALUES ($1,$2,$3,'VendorLedgerEntry',$4,$5,$6,CURRENT_TIMESTAMP)
    `, [
      `audit-${randomUUID()}`, req.user?.id ?? null, `CREATE_${data.kind}`, id,
      JSON.stringify(data), req.ip ?? null,
    ]);
    await client.query("COMMIT");
    return res.status(201).json({ id });
  } catch (error) {
    await client.query("ROLLBACK");
    const message = error instanceof Error ? error.message : "Unable to save vendor entry";
    return res.status(isMoneyConflict(error) || message.toLowerCase().includes("duplicate") ? 409 : 400).json({ error: message });
  } finally {
    client.release();
  }
});

app.post("/cash-movements/:id/returns", requireRole("OWNER", "ACCOUNTS"), async (req, res) => {
  const parsed = z.object({
    amountPaise: z.number().int().positive(),
    date: z.string().refine(isValidDateInput, "Invalid date"),
    idempotencyKey: z.string().uuid(),
    note: z.string().trim().max(500).optional(),
  }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json(parsed.error.flatten());
  if (parsed.data.date > businessDateNow()) return res.status(400).json({ error: "Cash returns cannot be future dated" });
  const originalId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `SELECT pg_advisory_xact_lock(hashtext($1))`,
      [`idempotency:CashReturn:${parsed.data.idempotencyKey}`],
    );
    const previous = await client.query(
      `SELECT "id" FROM "CashMovement" WHERE "idempotencyKey"=$1`,
      [`return:${parsed.data.idempotencyKey}`],
    );
    if (previous.rowCount) {
      await client.query("COMMIT");
      return res.status(200).json({ id: previous.rows[0].id, replayed: true });
    }
    const originalResult = await client.query(`
      SELECT movement."id" AS "movementId",movement."effectiveDate",movement."fromAccountId",
        movement."amountPaise",movement."vendorId",entry."id" AS "vendorEntryId",
        sourceAccount."legacyCustodyId" AS "custodyId",
        COALESCE(vendor."displayName",movement."counterpartySnapshot",'Cash recipient') AS "displayName"
      FROM "CashMovement" movement
      JOIN "CashLedgerAccount" sourceAccount ON sourceAccount."id"=movement."fromAccountId"
      LEFT JOIN "VendorLedgerEntry" entry ON movement."sourceType"='VENDOR_LEDGER_ENTRY'
        AND movement."sourceId"=entry."id" AND entry."kind"='CASH_PAYMENT'
      LEFT JOIN "Vendor" vendor ON vendor."id"=COALESCE(entry."vendorId",movement."vendorId")
      WHERE movement."type"='PAYMENT' AND (movement."id"=$1 OR entry."id"=$1)
      FOR UPDATE OF movement
    `, [originalId]);
    if (!originalResult.rowCount) throw new Error("Original source-traced cash payment not found");
    const original = originalResult.rows[0];
    if (parsed.data.date < businessDateFrom(original.effectiveDate)) {
      throw new Error("Cash return cannot be dated before its original payment");
    }
    const accountId = original.fromAccountId as string | null;
    const custodyId = original.custodyId as string | null;
    if (!accountId || !custodyId) throw new Error("Original payment has no cash account");
    await lockCustodyAccounts(client, [custodyId]);
    await assertDayOpen(client, parsed.data.date);
    const returnedTotal = await client.query(`
      SELECT
        COALESCE((
          SELECT SUM("amountPaise") FROM "CashMovement"
          WHERE "type"='RETURN' AND "reversesId"=$1
        ),0)
        - COALESCE((
          SELECT SUM(reversal."amountPaise")
          FROM "CashMovement" reversal
          JOIN "CashMovement" returned ON returned."id"=reversal."reversesId"
          WHERE reversal."type"='REVERSAL' AND returned."type"='RETURN'
            AND returned."reversesId"=$1
        ),0) AS amount
    `, [original.movementId]);
    const alreadyReturned = BigInt(returnedTotal.rows[0].amount);
    const originalAmount = BigInt(original.amountPaise);
    if (alreadyReturned + BigInt(parsed.data.amountPaise) > originalAmount) {
      throw new MoneyConflictError("Cash return exceeds the unreturned amount of the original payment");
    }
    const alreadyReversed = await client.query(
      `SELECT 1 FROM "CashMovement" WHERE "reversesId"=$1 AND "type"='REVERSAL' LIMIT 1`,
      [original.movementId],
    );
    if (alreadyReversed.rowCount) throw new MoneyConflictError("Original cash payment has already been reversed");
    const sourceLots = await client.query(`
      SELECT originalLot."lotId",originalLot."amountPaise"
      FROM "MovementLot" originalLot
      WHERE originalLot."movementId"=$1 AND originalLot."side"='OUT'
        AND originalLot."accountId"=$2
      ORDER BY (
        SELECT lot."sourceDate" FROM "CashLot" lot WHERE lot."id"=originalLot."lotId"
      ) DESC,originalLot."lotId" DESC
      FOR UPDATE OF originalLot
    `, [original.movementId, accountId]);
    const returnedByLot = await client.query(`
      SELECT returnedLots."lotId",SUM(returnedLots.amount) AS amount
      FROM (
        SELECT movement."id",incoming."lotId",
          incoming."amountPaise" - COALESCE((
            SELECT SUM(reversed."amountPaise")
            FROM "CashMovement" reversal
            JOIN "MovementLot" reversed ON reversed."movementId"=reversal."id"
              AND reversed."side"='OUT' AND reversed."accountId"=$2
              AND reversed."lotId"=incoming."lotId"
            WHERE reversal."reversesId"=movement."id" AND reversal."type"='REVERSAL'
          ),0) AS amount
        FROM "CashMovement" movement
      JOIN "MovementLot" incoming ON incoming."movementId"=movement."id"
        AND incoming."side"='IN' AND incoming."accountId"=$2
        WHERE movement."reversesId"=$1 AND movement."type"='RETURN'
      ) returnedLots
      GROUP BY returnedLots."lotId"
    `, [original.movementId, accountId]);
    const returnedLotAmounts = new Map<string, bigint>(
      returnedByLot.rows.map((row) => [row.lotId as string, BigInt(row.amount)]),
    );
    let remaining = BigInt(parsed.data.amountPaise);
    const allocations: CashLotAllocation[] = [];
    for (const row of sourceLots.rows) {
      const available = BigInt(row.amountPaise) - (returnedLotAmounts.get(row.lotId) ?? 0n);
      if (available <= 0n) continue;
      const restored = available < remaining ? available : remaining;
      allocations.push({ lotId: row.lotId, amountPaise: restored });
      remaining -= restored;
      if (remaining === 0n) break;
    }
    if (remaining > 0n) throw new MoneyConflictError("Original payment lot allocations cannot cover this return");

    const returnEntryId = original.vendorEntryId ? `vendor-return-${randomUUID()}` : null;
    if (returnEntryId && original.vendorId) {
      await client.query(`
        INSERT INTO "VendorLedgerEntry" (
          "id","vendorId","custodyId","userId","kind","state","amountPaise","date",
          "note","reversesId","idempotencyKey","createdAt"
        ) VALUES ($1,$2,$3,$4,'CASH_RETURN','POSTED',$5,$6::date,$7,$8,$9,CURRENT_TIMESTAMP)
      `, [
        returnEntryId, original.vendorId, custodyId, req.user?.id ?? null,
        parsed.data.amountPaise, parsed.data.date, parsed.data.note ?? null,
        original.vendorEntryId, `cash-return:${parsed.data.idempotencyKey}`,
      ]);
    }
    const returnMovementId = `cash-movement-return-${randomUUID()}`;
    await client.query(`
      INSERT INTO "CustodyEntry" (
        "id","custodyId","direction","amountPaise","reason","linkedRecord",
        "counterparty","purpose","note","date","createdAt","updatedAt"
      ) VALUES ($1,$2,'in',$3,'cash-return',$4,$5,'Return of cash payment',$6,$7::date,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
    `, [
      `entry-${randomUUID()}`, custodyId, parsed.data.amountPaise, returnEntryId ?? returnMovementId,
      original.displayName, parsed.data.note ?? null, parsed.data.date,
    ]);
    await postCashMovement(client, {
      id: returnMovementId,
      type: "RETURN",
      effectiveDate: parsed.data.date,
      toAccountId: accountId,
      vendorId: original.vendorId,
      sourceType: "CASH_RETURN",
      sourceId: returnEntryId ?? returnMovementId,
      amountPaise: BigInt(parsed.data.amountPaise),
      vendorDeltaPaise: original.vendorId ? BigInt(parsed.data.amountPaise) : 0n,
      purpose: "Return of cash payment",
      counterpartySnapshot: original.displayName,
      userId: req.user?.id ?? null,
      idempotencyKey: `return:${parsed.data.idempotencyKey}`,
      reversesId: original.movementId,
      incoming: allocations,
      eventState: "ACKNOWLEDGED",
    });
    await assertCashLedgerBalancesMatchLegacy(client, [custodyId]);
    await client.query("COMMIT");
    return res.status(201).json({ id: returnMovementId, originalMovementId: original.movementId, amountPaise: String(parsed.data.amountPaise) });
  } catch (error) {
    await client.query("ROLLBACK");
    const message = error instanceof Error ? error.message : "Unable to return cash";
    return res.status(isMoneyConflict(error) ? 409 : 400).json({ error: message });
  } finally {
    client.release();
  }
});

const unallocatedSplitSchema = z.object({
  date: z.string().refine(isValidDateInput, "Invalid date"),
  idempotencyKey: z.string().uuid(),
  allocations: z.array(z.object({
    custodyId: z.string().min(1),
    amountPaise: z.number().int().positive(),
  })).min(1),
}).refine((split) => new Set(split.allocations.map((row) => row.custodyId)).size === split.allocations.length, "Each cash account may appear only once");

app.post("/cash-pool/split", requireRole("OWNER", "ACCOUNTS"), async (req, res) => {
  const parsed = unallocatedSplitSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json(parsed.error.flatten());
  const data = parsed.data;
  const totalPaise = data.allocations.reduce((sum, row) => sum + BigInt(row.amountPaise), 0n);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('cash-pool-split'))`);
    const previous = await client.query(
      `SELECT "id" FROM "CashDistribution" WHERE "idempotencyKey" LIKE $1 LIMIT 1`,
      [`${data.idempotencyKey}:%`],
    );
    if (previous.rowCount) {
      await client.query("COMMIT");
      return res.status(200).json({ replayed: true });
    }
    await assertDayOpen(client, data.date);
    const custodyIds = data.allocations.map((row) => row.custodyId);
    await lockCustodyAccounts(client, [...custodyIds, "cash-pool"]);
    const custody = await client.query(
      `SELECT "id" FROM "CustodyAccount" WHERE "id"=ANY($1::text[]) AND "active"=true`,
      [custodyIds],
    );
    if (custody.rowCount !== custodyIds.length) throw new Error("A cash account was not found or is inactive");
    const poolAccountId = await shadowPoolAccount(client);
    const receipts = await client.query(`
      SELECT r."id",r."vendorId",r."amountPaise",r."date",
        r."amountPaise"
          - COALESCE((SELECT SUM(d."amountPaise") FROM "CashDistribution" d WHERE d."receiptId"=r."id" AND d."state"<>'REJECTED'),0)
          + COALESCE((SELECT SUM(dr."amountPaise") FROM "CashDistributionReversal" dr
            JOIN "CashDistribution" d ON d."id"=dr."distributionId" WHERE d."receiptId"=r."id"),0) AS remaining
      FROM "CashReceipt" r
      WHERE r."state"!='REVERSED' AND r."amountPaise">COALESCE(
        (SELECT SUM(d."amountPaise") FROM "CashDistribution" d WHERE d."receiptId"=r."id" AND d."state"<>'REJECTED'),0
      ) - COALESCE((SELECT SUM(dr."amountPaise") FROM "CashDistributionReversal" dr
        JOIN "CashDistribution" d ON d."id"=dr."distributionId" WHERE d."receiptId"=r."id"),0)
        AND NOT EXISTS (
          SELECT 1 FROM "CashReceipt" reversal
          WHERE reversal."reversesId"=r."id" AND reversal."isReversal"=true AND reversal."state"!='REVERSED'
        )
      ORDER BY r."date",r."createdAt"
      FOR UPDATE
    `);
    const availablePaise = receipts.rows.reduce((sum, row) => sum + BigInt(row.remaining), 0n);
    if (totalPaise > availablePaise) throw new Error("Split amount exceeds unallocated cash available");
    let receiptIndex = 0;
    let receiptRemaining = receipts.rows.length ? BigInt(receipts.rows[0].remaining) : 0n;
    let allocationIndex = 0;
    let allocationRemaining = BigInt(data.allocations[0].amountPaise);
    let distributionIndex = 0;
    while (allocationIndex < data.allocations.length) {
      while (receiptIndex < receipts.rows.length && receiptRemaining === 0n) {
        receiptIndex += 1;
        receiptRemaining = receiptIndex < receipts.rows.length ? BigInt(receipts.rows[receiptIndex].remaining) : 0n;
      }
      if (receiptIndex >= receipts.rows.length) throw new Error("Unable to allocate the requested cash amount");
      const amount = receiptRemaining < allocationRemaining ? receiptRemaining : allocationRemaining;
      const allocation = data.allocations[allocationIndex];
      const distributionId = `dist-${randomUUID()}`;
      const receiptId = receipts.rows[receiptIndex].id as string;
      await client.query(`
        INSERT INTO "CashDistribution" (
          "id","receiptId","custodyId","amountPaise","date","handedTo","acknowledged","state",
          "idempotencyKey","createdAt","updatedAt"
        ) VALUES ($1,$2,$3,$4,$5::date,'Office cash split',false,'PENDING_ACKNOWLEDGEMENT',$6,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
      `, [
        distributionId, receiptId, allocation.custodyId,
        amount.toString(), data.date, `${data.idempotencyKey}:${distributionIndex}`,
      ]);
      const cashLotId = await shadowReceiptLot(client, receiptId);
      const recipientAccountId = await shadowAccountForCustody(client, allocation.custodyId);
      await postCashMovement(client, {
        id: `cash-movement-distribution-${distributionId}`,
        type: "ALLOCATE",
        effectiveDate: data.date,
        fromAccountId: poolAccountId,
        toAccountId: recipientAccountId,
        vendorId: receipts.rows[receiptIndex].vendorId ?? null,
        sourceType: "CASH_DISTRIBUTION",
        sourceId: distributionId,
        amountPaise: amount,
        purpose: "Cash Pool allocation",
        counterpartySnapshot: "Office cash split",
        userId: req.user?.id ?? null,
        idempotencyKey: `distribution:${distributionId}`,
        out: [{ lotId: cashLotId, amountPaise: amount }],
        eventState: "IN_TRANSIT",
      });
      receiptRemaining -= amount;
      allocationRemaining -= amount;
      distributionIndex += 1;
      if (allocationRemaining === 0n) {
        allocationIndex += 1;
        if (allocationIndex < data.allocations.length) allocationRemaining = BigInt(data.allocations[allocationIndex].amountPaise);
      }
    }
    await client.query(`
      UPDATE "CashReceipt" r SET "state"=CASE
        WHEN r."amountPaise"<=COALESCE((SELECT SUM(d."amountPaise") FROM "CashDistribution" d WHERE d."receiptId"=r."id" AND d."state"<>'REJECTED'),0)
          - COALESCE((SELECT SUM(dr."amountPaise") FROM "CashDistributionReversal" dr
            JOIN "CashDistribution" d ON d."id"=dr."distributionId" WHERE d."receiptId"=r."id"),0)
        THEN 'FULLY_DISTRIBUTED'::"CashReceiptStatus" ELSE 'PARTLY_DISTRIBUTED'::"CashReceiptStatus" END
      WHERE r."id" IN (SELECT DISTINCT "receiptId" FROM "CashDistribution" WHERE "idempotencyKey" LIKE $1)
    `, [`${data.idempotencyKey}:%`]);
    await client.query(`
      INSERT INTO "AuditLog" ("id","userId","action","entity","entityId","afterJson","ip","timestamp")
      VALUES ($1,$2,'SPLIT_UNALLOCATED_CASH','CashDistribution',$3,$4,$5,CURRENT_TIMESTAMP)
    `, [
      `audit-${randomUUID()}`, req.user?.id ?? null, data.idempotencyKey,
      JSON.stringify(data), req.ip ?? null,
    ]);
    await client.query("COMMIT");
    return res.status(201).json({ allocatedPaise: totalPaise.toString(), distributionCount: distributionIndex });
  } catch (error) {
    await client.query("ROLLBACK");
    const message = error instanceof Error ? error.message : "Unable to split unallocated cash";
    return res.status(isMoneyConflict(error) ? 409 : 400).json({ error: message });
  } finally {
    client.release();
  }
});

const exchangeSchema = z.object({
  vendorId: z.string().min(1),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((value) => {
    const date = new Date(`${value}T00:00:00.000Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
  }),
  amountPaise: z.number().int().positive(),
  utr: z.string().trim().min(6),
  bankAccountId: z.string().min(1).optional(),
  purpose: z.string().trim().min(1),
  idempotencyKey: z.string().uuid(),
  receipt: z.object({
    amountPaise: z.number().int().positive(),
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(isValidDateInput).optional(),
    receivedBy: z.string().trim().min(1),
    idempotencyKey: z.string().uuid(),
    distributions: z.array(z.object({
      custodyId: z.string().min(1),
      amountPaise: z.number().int().positive(),
      handedTo: z.string().trim().min(1),
    })).optional().default([]),
  }).optional(),
});

app.post("/exchanges", requireRole("OWNER", "ACCOUNTS"), async (req, res) => {
  const parsed = exchangeSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json(parsed.error.flatten());
  const data = parsed.data;
  if (data.receipt) {
    try {
      distributionRemainder(data.receipt.amountPaise, data.receipt.distributions.map((item) => item.amountPaise));
    } catch (error) {
      return res.status(400).json({ error: error instanceof Error ? error.message : "Invalid receipt distribution" });
    }
    if (new Set(data.receipt.distributions.map((item) => item.custodyId)).size !== data.receipt.distributions.length) {
      return res.status(400).json({ error: "Each custody account may appear only once" });
    }
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const previous = await client.query(`
      SELECT t."id" AS "transferId",e."id" AS "exchangeId",r."id" AS "receiptId"
      FROM "BankTransfer" t
      LEFT JOIN "Exchange" e ON t."id"=ANY(e."transferIds")
      LEFT JOIN "CashReceipt" r ON r."idempotencyKey"=$2
      WHERE t."idempotencyKey"=$1
      LIMIT 1
    `, [data.idempotencyKey, data.receipt?.idempotencyKey ?? null]);
    if (previous.rowCount) {
      await client.query("COMMIT");
      return res.status(200).json({ ...previous.rows[0], id: previous.rows[0].exchangeId, idempotent: true });
    }
    await assertDayOpen(client, data.date);
    if (data.receipt) await assertDayOpen(client, data.receipt.date ?? data.date);
    const duplicate = await client.query(`
      SELECT "id" FROM "BankTransfer"
      WHERE upper(regexp_replace(btrim("utr"), '[[:space:]]+', '', 'g'))=$1
        AND "isReversal"=false
      LIMIT 1
    `, [normalizeUtr(data.utr)]);
    if (duplicate.rowCount) throw new MoneyConflictError("Duplicate UTR");

    const vendor = await client.query(`
      SELECT v."status",account."id" AS "vendorBankAccountId"
      FROM "Vendor" v
      LEFT JOIN LATERAL (
        SELECT a."id" FROM "VendorBankAccount" a
        WHERE a."vendorId"=v."id" AND a."active"=true
        ORDER BY a."isDefault" DESC,a."createdAt" LIMIT 1
      ) account ON true
      WHERE v."id"=$1
    `, [data.vendorId]);
    if (!vendor.rowCount) throw new Error("Vendor not found");
    if (vendor.rows[0].status === "DISPUTED" || vendor.rows[0].status === "BLOCKED") {
      throw new Error("Vendor is disputed or blocked");
    }
    if (vendor.rows[0].status === "NEEDS_REVIEW") {
      throw new Error("Vendor must be reviewed before transfers");
    }
    if (data.bankAccountId) {
      const companyBankAccount = await client.query(
        `SELECT "id" FROM "BankAccount" WHERE "id"=$1 AND "active"=true`,
        [data.bankAccountId],
      );
      if (!companyBankAccount.rowCount) throw new Error("Company bank account not found or inactive");
    }

    const receiptId = data.receipt ? `receipt-${randomUUID()}` : null;
    const receiptCustodyIds = data.receipt?.distributions.map((item) => item.custodyId) ?? [];
    if (data.receipt) {
      await lockCustodyAccounts(client, [...receiptCustodyIds, "cash-pool"]);
      const custodyAccounts = await client.query(
        `SELECT "id" FROM "CustodyAccount" WHERE "id"=ANY($1::text[]) AND "active"=true`,
        [receiptCustodyIds],
      );
      if (custodyAccounts.rowCount !== receiptCustodyIds.length) throw new Error("A custody account was not found or is inactive");
    }

    const transferId = `transfer-${randomUUID()}`;
    await client.query(`
      INSERT INTO "BankTransfer" (
        "id","vendorId","vendorBankAccountId","bankAccountId","userId","date","amountPaise",
        "utr","purpose","state","idempotencyKey","createdAt","updatedAt"
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'POSTED',$10,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
    `, [
      transferId, data.vendorId, vendor.rows[0].vendorBankAccountId ?? null, data.bankAccountId ?? null,
      req.user?.id ?? "seed-owner", data.date, data.amountPaise, data.utr, data.purpose,
      data.idempotencyKey,
    ]);

    if (data.receipt && receiptId) {
      const remainder = distributionRemainder(
        data.receipt.amountPaise,
        data.receipt.distributions.map((item) => item.amountPaise),
      );
      await client.query(`
        INSERT INTO "CashReceipt" (
          "id","vendorId","userId","date","amountPaise","receivedBy","purpose","state",
          "idempotencyKey","createdAt","updatedAt"
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
      `, [
        receiptId, data.vendorId, req.user?.id ?? "seed-owner", data.receipt.date ?? data.date,
        data.receipt.amountPaise, data.receipt.receivedBy, data.purpose,
        remainder === 0n ? "FULLY_DISTRIBUTED" : "PARTLY_DISTRIBUTED", data.receipt.idempotencyKey,
      ]);
      const receiptDate = data.receipt.date ?? data.date;
      const lotId = `cash-lot-receipt-${receiptId}`;
      const poolAccountId = await shadowPoolAccount(client);
      await createCashLot(client, {
        id: lotId,
        sourceType: "RECEIPT",
        sourceId: receiptId,
        sourceDate: receiptDate,
        amountPaise: BigInt(data.receipt.amountPaise),
        attributionState: "ATTRIBUTED",
        vendorId: data.vendorId,
        createdById: req.user?.id ?? null,
      });
      await postCashMovement(client, {
        id: `cash-movement-receipt-${receiptId}`,
        type: "RECEIPT",
        effectiveDate: receiptDate,
        toAccountId: poolAccountId,
        vendorId: data.vendorId,
        sourceType: "CASH_RECEIPT",
        sourceId: receiptId,
        amountPaise: BigInt(data.receipt.amountPaise),
        vendorDeltaPaise: BigInt(data.receipt.amountPaise),
        purpose: data.purpose,
        userId: req.user?.id ?? null,
        idempotencyKey: `receipt:${data.receipt.idempotencyKey}`,
        incoming: [{ lotId, amountPaise: BigInt(data.receipt.amountPaise) }],
        eventState: "ACKNOWLEDGED",
      });
      for (const distribution of data.receipt.distributions) {
        const distributionId = `dist-${randomUUID()}`;
        await client.query(`
          INSERT INTO "CashDistribution" (
            "id","receiptId","custodyId","amountPaise","date","handedTo","acknowledgement","acknowledged",
            "state","idempotencyKey","createdAt","updatedAt"
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,true,'ACKNOWLEDGED',$8,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
        `, [
          distributionId, receiptId, distribution.custodyId,
          distribution.amountPaise, data.receipt.date ?? data.date, distribution.handedTo,
          distribution.handedTo, randomUUID(),
        ]);
        const accountId = await shadowAccountForCustody(client, distribution.custodyId);
        const allocation = { lotId, amountPaise: BigInt(distribution.amountPaise) };
        await postCashMovement(client, {
          id: `cash-movement-distribution-${distributionId}`,
          type: "ALLOCATE",
          effectiveDate: receiptDate,
          fromAccountId: poolAccountId,
          toAccountId: accountId,
          vendorId: data.vendorId,
          sourceType: "CASH_DISTRIBUTION",
          sourceId: distributionId,
          amountPaise: allocation.amountPaise,
          purpose: "Receipt distribution",
          counterpartySnapshot: distribution.handedTo,
          userId: req.user?.id ?? null,
          idempotencyKey: `distribution:${distributionId}`,
          out: [allocation],
          incoming: [allocation],
          eventState: "ACKNOWLEDGED",
        });
      }
      if (receiptCustodyIds.length) await assertCashLedgerBalancesMatchLegacy(client, receiptCustodyIds);
    }

    const exchangeId = `exchange-${randomUUID()}`;
    await client.query(`
      INSERT INTO "Exchange" (
        "id","vendorId","status","purpose","transferIds","receiptIds","createdAt","updatedAt"
      ) VALUES ($1,$2,'OPEN',$3,$4,$5,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
    `, [exchangeId, data.vendorId, data.purpose, [transferId], receiptId ? [receiptId] : []]);
    await client.query(`
      INSERT INTO "AuditLog" ("id","userId","action","entity","entityId","afterJson","ip","timestamp")
      VALUES ($1,$2,'CREATE_EXCHANGE','Exchange',$3,$4,$5,CURRENT_TIMESTAMP)
    `, [
      `audit-${randomUUID()}`, req.user?.id ?? null, exchangeId,
      JSON.stringify({
        transferId,
        receiptId,
        cashReceipt: data.receipt ? {
          amountPaise: data.receipt.amountPaise,
          receivedBy: data.receipt.receivedBy,
          creditedToCustody: data.receipt.distributions.map(({ custodyId, amountPaise }) => ({ custodyId, amountPaise })),
          creditedImmediately: data.receipt.distributions.length > 0,
        } : null,
      }), req.ip ?? null,
    ]);

    await client.query("COMMIT");
    res.status(201).json({ id: exchangeId, transferId, receiptId });
  } catch (error) {
    await client.query("ROLLBACK");
    const message = error instanceof Error ? error.message : "Unable to save exchange";
    res.status(isMoneyConflict(error) || (error as { code?: string }).code === "23505" ? 409 : 400).json({ error: message });
  } finally {
    client.release();
  }
});

app.post("/distributions/:id/acknowledge", requireRole("OWNER", "ACCOUNTS"), async (req, res) => {
  const entryId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const ack = z.object({ acknowledgement: z.string().min(2) }).safeParse(req.body);
  if (!ack.success) return res.status(400).json(ack.error.flatten());
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const distribution = await client.query(
      `SELECT "id","date","custodyId","acknowledged" FROM "CashDistribution" WHERE "id"=$1 FOR UPDATE`,
      [entryId],
    );
    if (!distribution.rowCount) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Distribution not found" });
    }
    if (distribution.rows[0].acknowledged) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "Distribution has already been acknowledged" });
    }
    await assertDayOpen(client, businessDateNow());
    await lockCustodyAccounts(client, [distribution.rows[0].custodyId]);
    const result = await client.query(`
      UPDATE "CashDistribution"
      SET "acknowledged"=true,"acknowledgement"=$1,"state"='ACKNOWLEDGED',"updatedAt"=CURRENT_TIMESTAMP
      WHERE "id"=$2 AND "acknowledged"=false
      RETURNING "receiptId","custodyId","amountPaise"
    `, [ack.data.acknowledgement, entryId]);
    if (!result.rowCount) {
      const existing = await client.query(`SELECT "id" FROM "CashDistribution" WHERE "id"=$1`, [entryId]);
      await client.query("ROLLBACK");
      if (!existing.rowCount) return res.status(404).json({ error: "Distribution not found" });
      return res.status(409).json({ error: "Distribution has already been acknowledged" });
    }
    await client.query(`
      INSERT INTO "CustodyEntry" ("id","custodyId","direction","amountPaise","reason","linkedRecord","createdAt","updatedAt")
      VALUES ($1,$2,'in',$3,'distribution',$4,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
    `, [`entry-${randomUUID()}`, result.rows[0].custodyId, result.rows[0].amountPaise, result.rows[0].receiptId]);
    const shadowMovement = await client.query(`
      SELECT "id","toAccountId","amountPaise" FROM "CashMovement"
      WHERE "sourceType"='CASH_DISTRIBUTION' AND "sourceId"=$1
      FOR UPDATE
    `, [entryId]);
    if (!shadowMovement.rowCount) throw new Error("Cash distribution has no shadow movement; run the cash-ledger catch-up before acknowledging it");
    const movement = shadowMovement.rows[0];
    const outLots = await client.query(`
      SELECT "lotId","amountPaise" FROM "MovementLot"
      WHERE "movementId"=$1 AND "side"='OUT' ORDER BY "lotId"
    `, [movement.id]);
    for (const lot of outLots.rows) {
      await client.query(`
        INSERT INTO "MovementLot" ("movementId","lotId","accountId","side","amountPaise")
        VALUES ($1,$2,$3,'IN',$4)
      `, [movement.id, lot.lotId, movement.toAccountId, String(lot.amountPaise)]);
    }
    await client.query(`
      INSERT INTO "CashMovementEvent" ("id","movementId","state","actorId","reason","createdAt")
      VALUES ($1,$2,'ACKNOWLEDGED',$3,$4,clock_timestamp())
    `, [`${movement.id}:acknowledged:${randomUUID()}`, movement.id, req.user?.id ?? null, ack.data.acknowledgement]);
    await assertCashLedgerBalancesMatchLegacy(client, [result.rows[0].custodyId]);
    await client.query(`
      INSERT INTO "AuditLog" ("id","userId","action","entity","entityId","beforeJson","afterJson","ip","timestamp")
      VALUES (gen_random_uuid()::text,$1,'ACKNOWLEDGE_DISTRIBUTION','CashDistribution',$2,$3,$4,$5,CURRENT_TIMESTAMP)
    `, [
      req.user?.id ?? null,
      entryId,
      JSON.stringify({ acknowledged: false, state: "PENDING_ACKNOWLEDGEMENT" }),
      JSON.stringify({
        acknowledged: true,
        acknowledgement: ack.data.acknowledgement,
        receiptId: result.rows[0].receiptId,
        custodyId: result.rows[0].custodyId,
        amountPaise: String(result.rows[0].amountPaise),
      }),
      req.ip ?? null,
    ]);
    await client.query("COMMIT");
    res.json({ acknowledged: true, id: entryId });
  } catch (error) {
    await client.query("ROLLBACK");
    if (isMoneyConflict(error)) return res.status(409).json({ error: error.message });
    console.error(error);
    res.status(500).json({ error: "Unable to acknowledge distribution" });
  } finally {
    client.release();
  }
});

app.post("/distributions/:id/reject", requireRole("OWNER", "ACCOUNTS"), async (req, res) => {
  const parsed = z.object({ reason: z.string().trim().min(2).max(500) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json(parsed.error.flatten());
  const distributionId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await client.query(`
      SELECT "id","receiptId","custodyId","amountPaise","state","acknowledged"
      FROM "CashDistribution" WHERE "id"=$1 FOR UPDATE
    `, [distributionId]);
    if (!result.rowCount) throw new Error("Cash distribution not found");
    const distribution = result.rows[0];
    if (distribution.acknowledged || distribution.state !== "PENDING_ACKNOWLEDGEMENT") {
      throw new MoneyConflictError("Only in-transit cash distributions can be rejected");
    }
    const effectiveDate = businessDateNow();
    await assertDayOpen(client, effectiveDate);
    await lockCustodyAccounts(client, [distribution.custodyId, "cash-pool"]);
    const movementResult = await client.query(`
      SELECT "id","fromAccountId","amountPaise" FROM "CashMovement"
      WHERE "sourceType"='CASH_DISTRIBUTION' AND "sourceId"=$1 FOR UPDATE
    `, [distributionId]);
    if (!movementResult.rowCount) throw new Error("Cash distribution has no source lot movement; run the cash-ledger catch-up");
    const movement = movementResult.rows[0];
    const outLots = await client.query(`
      SELECT "lotId","amountPaise" FROM "MovementLot"
      WHERE "movementId"=$1 AND "side"='OUT' ORDER BY "lotId"
    `, [movement.id]);
    const restoredLots = outLots.rows.map((row) => ({ lotId: row.lotId as string, amountPaise: BigInt(row.amountPaise) }));
    await client.query(
      `UPDATE "CashDistribution" SET "state"='REJECTED',"updatedAt"=CURRENT_TIMESTAMP WHERE "id"=$1`,
      [distributionId],
    );
    await postCashMovement(client, {
      id: `cash-movement-rejected-distribution-${distributionId}`,
      type: "REVERSAL",
      effectiveDate,
      toAccountId: movement.fromAccountId,
      sourceType: "DISTRIBUTION_REJECTION",
      sourceId: movement.id,
      amountPaise: BigInt(movement.amountPaise),
      purpose: "Rejected cash distribution",
      counterpartySnapshot: parsed.data.reason,
      userId: req.user?.id ?? null,
      idempotencyKey: `distribution-rejection:${distributionId}`,
      reversesId: movement.id,
      incoming: restoredLots,
      eventState: "ACKNOWLEDGED",
    });
    await client.query(`
      INSERT INTO "CashMovementEvent" ("id","movementId","state","actorId","reason","createdAt")
      VALUES ($1,$2,'REJECTED',$3,$4,clock_timestamp())
    `, [`${movement.id}:rejected:${randomUUID()}`, movement.id, req.user?.id ?? null, parsed.data.reason]);
    await assertCashLedgerBalancesMatchLegacy(client, []);
    await client.query(`
      UPDATE "CashReceipt" receipt SET "state"=CASE
        WHEN receipt."amountPaise"<=COALESCE((
          SELECT SUM(distribution."amountPaise") FROM "CashDistribution" distribution
          WHERE distribution."receiptId"=receipt."id" AND distribution."state"<>'REJECTED'
        ),0)-COALESCE((
          SELECT SUM(reversal."amountPaise") FROM "CashDistributionReversal" reversal
          JOIN "CashDistribution" distribution ON distribution."id"=reversal."distributionId"
          WHERE distribution."receiptId"=receipt."id"
        ),0)
        THEN 'FULLY_DISTRIBUTED'::"CashReceiptStatus"
        ELSE 'PARTLY_DISTRIBUTED'::"CashReceiptStatus"
      END
      WHERE receipt."id"=$1
    `, [distribution.receiptId]);
    await audit(req.user?.id, "REJECT_CASH_DISTRIBUTION", "CashDistribution", distributionId, {
      state: "PENDING_ACKNOWLEDGEMENT",
    }, { state: "REJECTED", reason: parsed.data.reason }, req.ip, client);
    await client.query("COMMIT");
    return res.json({ id: distributionId, state: "REJECTED" });
  } catch (error) {
    await client.query("ROLLBACK");
    const message = error instanceof Error ? error.message : "Unable to reject cash distribution";
    return res.status(isMoneyConflict(error) ? 409 : 400).json({ error: message });
  } finally {
    client.release();
  }
});

const reversalEntitySchema = z.enum([
  "BankTransfer",
  "BankEntry",
  "CashReceipt",
  "VendorLedgerEntry",
  "CustodyMovement",
  "CashDistribution",
]);

async function loadReversalSource(client: pg.PoolClient, entity: z.infer<typeof reversalEntitySchema>, entityId: string) {
  if (entity === "BankTransfer" || entity === "BankEntry" || entity === "CashReceipt" || entity === "VendorLedgerEntry" || entity === "CashDistribution") {
    const table = entity;
    return client.query(`SELECT * FROM "${table}" WHERE "id"=$1 FOR UPDATE`, [entityId]);
  }
  return client.query(`
    SELECT * FROM "CustodyEntry"
    WHERE "reason"<>'distribution' AND ("id"=$1 OR "linkedRecord"=$1)
    ORDER BY "date","createdAt","id"
    FOR UPDATE
  `, [entityId]);
}

async function dependentCashEntries(
  client: pg.PoolClient,
  custodyIds: string[],
  effectiveDate: string,
  createdAt: Date,
  excludedReference: string,
) {
  if (!custodyIds.length) return [];
  const result = await client.query(`
    SELECT entries."id" FROM (
      SELECT e."id",e."custodyId",("date" AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata')::date AS "effectiveDate",e."createdAt"
      FROM "CustodyEntry" e
      WHERE e."custodyId"=ANY($1::text[]) AND e."reason"<>'distribution'
        AND e."linkedRecord" IS DISTINCT FROM $3
      UNION ALL
      SELECT d."id",d."custodyId",("date" AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata')::date,d."createdAt"
      FROM "CashDistribution" d
      WHERE d."custodyId"=ANY($1::text[]) AND d."acknowledged"=true
    ) entries
    WHERE entries."effectiveDate">$2::date
      OR (entries."effectiveDate"=$2::date AND entries."createdAt">$4)
    ORDER BY entries."effectiveDate",entries."createdAt",entries."id"
  `, [custodyIds, effectiveDate, excludedReference, createdAt]);
  return result.rows;
}

app.post("/entries/:id/reverse", requireRole("OWNER", "ACCOUNTS"), async (req, res) => {
  const parsed = z.object({
    entity: reversalEntitySchema,
    reason: z.string().trim().min(20),
    idempotencyKey: z.string().uuid(),
  }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json(parsed.error.flatten());
  const entityId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`idempotency:Reversal:${parsed.data.idempotencyKey}`]);
    const previous = await client.query(
      `SELECT "id","state","entityType","entityId","reason" FROM "Reversal" WHERE "idempotencyKey"=$1`,
      [parsed.data.idempotencyKey],
    );
    if (previous.rowCount) {
      const existing = previous.rows[0];
      if (existing.entityType !== parsed.data.entity || existing.entityId !== entityId || existing.reason !== parsed.data.reason) {
        throw new MoneyConflictError("Idempotency key was already used for a different reversal request");
      }
      await client.query("COMMIT");
      return res.status(202).json({ id: existing.id, state: existing.state, replayed: true });
    }
    const priorDecision = await client.query(`
      SELECT "id","state" FROM "Reversal"
      WHERE "entityType"=$1 AND "entityId"=$2
      ORDER BY "createdAt" DESC LIMIT 1
      FOR UPDATE
    `, [parsed.data.entity, entityId]);
    if (priorDecision.rows[0]?.state === "APPROVED") {
      throw new MoneyConflictError("Entry has already been reversed");
    }
    if (priorDecision.rows[0]?.state === "REQUESTED") {
      throw new MoneyConflictError("A reversal request is already pending");
    }
    const source = await loadReversalSource(client, parsed.data.entity, entityId);
    if (!source.rowCount) throw new Error("Original entry not found");
    const original = source.rows[0];
    if (original.isReversal || original.reversesId || original.state === "REVERSED" || original.reason === "reversal") {
      throw new MoneyConflictError("Entry is already reversed");
    }
    if (parsed.data.entity === "CashDistribution") {
      const reversed = await client.query(
        `SELECT 1 FROM "CashDistributionReversal" WHERE "distributionId"=$1`,
        [entityId],
      );
      if (reversed.rowCount) throw new MoneyConflictError("Distribution has already been reversed");
    }
    const id = `reversal-${randomUUID()}`;
    await client.query(`
      INSERT INTO "Reversal" (
        "id","requesterId","reason","state","entityType","entityId","idempotencyKey","createdAt","updatedAt"
      ) VALUES ($1,$2,$3,'REQUESTED',$4,$5,$6,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
    `, [id, req.user?.id, parsed.data.reason, parsed.data.entity, entityId, parsed.data.idempotencyKey]);
    await audit(req.user?.id, "REQUEST_REVERSAL", parsed.data.entity, entityId, null, {
      reversalId: id,
      reason: parsed.data.reason,
    }, req.ip, client);
    await client.query("COMMIT");
    return res.status(202).json({ id, state: "REQUESTED" });
  } catch (error) {
    await client.query("ROLLBACK");
    const message = error instanceof Error ? error.message : "Unable to request reversal";
    return res.status(isMoneyConflict(error) || (error as { code?: string }).code === "23505" ? 409 : 400)
      .json({ error: message });
  } finally {
    client.release();
  }
});

app.get("/approvals/reversals", requireRole("OWNER", "CEO"), async (_req, res) => {
  const result = await pool.query(`
    SELECT r."id",r."entityType",r."entityId",r."reason",r."createdAt",
      u."name" AS "requesterName",u."email" AS "requesterEmail"
    FROM "Reversal" r
    JOIN "User" u ON u."id"=r."requesterId"
    WHERE r."state"='REQUESTED'
    ORDER BY r."createdAt","id"
  `);
  res.json({ items: result.rows });
});

app.post("/reversals/:id/reject", requireRole("OWNER", "CEO"), async (req, res) => {
  const parsed = z.object({ reason: z.string().trim().min(10).max(500) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json(parsed.error.flatten());
  const reversalId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await client.query(`
      UPDATE "Reversal"
      SET "state"='REJECTED',"reviewedById"=$2,"reviewedAt"=CURRENT_TIMESTAMP,
        "resolutionNote"=$3,"updatedAt"=CURRENT_TIMESTAMP
      WHERE "id"=$1 AND "state"='REQUESTED'
      RETURNING "entityType","entityId","reason"
    `, [reversalId, req.user?.id, parsed.data.reason]);
    if (!result.rowCount) throw new MoneyConflictError("Pending reversal request not found");
    await audit(req.user?.id, "REJECT_REVERSAL", result.rows[0].entityType, result.rows[0].entityId, {
      state: "REQUESTED",
      reason: result.rows[0].reason,
    }, { state: "REJECTED", reason: parsed.data.reason }, req.ip, client);
    await client.query("COMMIT");
    return res.json({ id: reversalId, state: "REJECTED" });
  } catch (error) {
    await client.query("ROLLBACK");
    return res.status(isMoneyConflict(error) ? 409 : 400).json({
      error: error instanceof Error ? error.message : "Unable to reject reversal",
    });
  } finally {
    client.release();
  }
});

app.post("/reversals/:id/approve", requireRole("OWNER", "CEO"), async (req, res) => {
  const parsed = z.object({ reason: z.string().trim().max(500).optional() }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json(parsed.error.flatten());
  const reversalId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const request = await client.query(`SELECT * FROM "Reversal" WHERE "id"=$1 FOR UPDATE`, [reversalId]);
    if (!request.rowCount) throw new Error("Reversal request not found");
    const reversal = request.rows[0];
    if (reversal.state === "APPROVED") {
      await client.query("COMMIT");
      return res.json({ id: reversalId, state: "APPROVED", replayed: true });
    }
    if (reversal.state !== "REQUESTED") throw new MoneyConflictError("Reversal request is no longer pending");
    const entity = reversalEntitySchema.safeParse(reversal.entityType);
    if (!entity.success) throw new Error("Unsupported reversal entity");
    const sourceResult = await loadReversalSource(client, entity.data, reversal.entityId);
    if (!sourceResult.rowCount) throw new Error("Original entry not found");
    let originals = sourceResult.rows;
    const original = originals[0];
    if (entity.data === "CustodyMovement" && original.linkedRecord) {
      const movementRows = await client.query(`
        SELECT * FROM "CustodyEntry" WHERE "linkedRecord"=$1 AND "reason"<>'distribution'
        ORDER BY "date","createdAt","id" FOR UPDATE
      `, [original.linkedRecord]);
      originals = movementRows.rows;
    }
    if (original.isReversal || original.reversesId || original.state === "REVERSED" || original.reason === "reversal") {
      throw new MoneyConflictError("Entry is already reversed");
    }
    const reversalDate = businessDateNow();
    await assertDayOpen(client, reversalDate);

    let dependentIds: string[] = [];
    if (entity.data === "CashReceipt") {
      const dependents = await client.query(`
        SELECT d."id" FROM "CashDistribution" d
        WHERE d."receiptId"=$1
          AND NOT EXISTS (
            SELECT 1 FROM "CashDistributionReversal" dr WHERE dr."distributionId"=d."id"
          )
        ORDER BY d."date",d."createdAt",d."id"
      `, [reversal.entityId]);
      dependentIds = dependents.rows.map((row) => row.id);
    } else if (entity.data === "BankEntry") {
      const dependents = await client.query(`
        SELECT match."id" FROM "ExchangeMatch" match
        WHERE match."bankEntryId"=$1 AND match."reversesId" IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM "ExchangeMatch" reversal WHERE reversal."reversesId"=match."id"
          )
        ORDER BY match."date",match."createdAt",match."id"
      `, [reversal.entityId]);
      dependentIds = dependents.rows.map((row) => row.id);
    } else if (entity.data === "CustodyMovement") {
      const linkedRecord = original.linkedRecord ?? original.id;
      const accountIds = [...new Set(originals.map((row) => row.custodyId))];
      await lockCustodyAccounts(client, accountIds);
      const inTransit = await client.query(`
        SELECT 1 FROM "CashMovement" movement
        JOIN LATERAL (
          SELECT "state" FROM "CashMovementEvent" event
          WHERE event."movementId"=movement."id"
          ORDER BY event."createdAt" DESC,event."id" DESC LIMIT 1
        ) state ON state."state"='IN_TRANSIT'
        WHERE movement."sourceType"='CUSTODY_MOVEMENT' AND movement."sourceId"=$1
      `, [linkedRecord]);
      if (inTransit.rowCount) throw new MoneyConflictError("Reject or acknowledge the in-transit transfer before requesting reversal");
      const dependents = await dependentCashEntries(
        client,
        accountIds,
        businessDateFrom(original.date),
        original.createdAt,
        linkedRecord,
      );
      dependentIds = dependents.map((row) => row.id);
      for (const row of originals.filter((entry) => entry.direction === "in")) {
        await assertCustodyBalanceAfterOutflow(client, row.custodyId, reversalDate, BigInt(row.amountPaise));
      }
    } else if (entity.data === "CashDistribution") {
      await lockCustodyAccounts(client, [original.custodyId]);
      if (original.acknowledged) {
        const dependents = await dependentCashEntries(
          client,
          [original.custodyId],
          businessDateFrom(original.date),
          original.createdAt,
          original.id,
        );
        dependentIds = dependents.map((row) => row.id);
        await assertCustodyBalanceAfterOutflow(client, original.custodyId, reversalDate, BigInt(original.amountPaise));
      }
    } else if (entity.data === "VendorLedgerEntry" && original.kind === "CASH_PAYMENT") {
      await lockCustodyAccounts(client, [original.custodyId]);
      const dependents = await dependentCashEntries(
        client,
        [original.custodyId],
        businessDateFrom(original.date),
        original.createdAt,
        original.id,
      );
      dependentIds = dependents.map((row) => row.id);
    }
    if (dependentIds.length) {
      throw new MoneyConflictError("Reversal is blocked by dependent ledger entries", { dependents: dependentIds });
    }

    if (entity.data === "BankTransfer") {
      await client.query(`
        INSERT INTO "BankTransfer" (
          "id","vendorId","vendorBankAccountId","bankAccountId","userId","date","amountPaise",
          "utr","purpose","remarks","state","isReversal","reversesId","idempotencyKey","createdAt","updatedAt"
        ) VALUES ($1,$2,$3,$4,$5,$6::date,$7,$8,'Reversal',$9,'POSTED',true,$10,$11,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
      `, [
        `transfer-reverse-${randomUUID()}`, original.vendorId, original.vendorBankAccountId,
        original.bankAccountId, req.user?.id, reversalDate, original.amountPaise,
        `REV-${original.utr}-${randomUUID().slice(0, 8)}`, reversal.reason, original.id,
        `reversal-post:${reversalId}`,
      ]);
    } else if (entity.data === "BankEntry") {
      await client.query(`
        INSERT INTO "BankEntry" (
          "id","bankAccountId","vendorId","direction","date","amountPaise","utr","purpose",
          "state","createdById","idempotencyKey","reversesId","createdAt"
        ) VALUES ($1,$2,$3,$4,$5::date,$6,$7,'Reversal','POSTED',$8,$9,$10,CURRENT_TIMESTAMP)
      `, [
        `bank-entry-reverse-${randomUUID()}`, original.bankAccountId, original.vendorId,
        original.direction === "IN" ? "OUT" : "IN", reversalDate, original.amountPaise,
        `REV-${original.utr}-${randomUUID().slice(0, 8)}`, req.user?.id,
        `reversal-post:${reversalId}`, original.id,
      ]);
    } else if (entity.data === "CashReceipt") {
      await client.query(`
        INSERT INTO "CashReceipt" (
          "id","vendorId","userId","date","amountPaise","receivedBy","purpose","remarks",
          "state","isReversal","reversesId","idempotencyKey","createdAt","updatedAt"
        ) VALUES ($1,$2,$3,$4::date,$5,$6,'Reversal',$7,'POSTED',true,$8,$9,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
      `, [
        `receipt-reverse-${randomUUID()}`, original.vendorId, req.user?.id, reversalDate,
        original.amountPaise, original.receivedBy, reversal.reason, original.id,
        `reversal-post:${reversalId}`,
      ]);
      const cashMovement = await client.query(
        `SELECT "id" FROM "CashMovement" WHERE "sourceType"='CASH_RECEIPT' AND "sourceId"=$1`,
        [original.id],
      );
      if (!cashMovement.rowCount) throw new Error("Cash receipt has no source lot movement; run the cash-ledger catch-up");
      const affected = await reverseCashMovement(
        client, cashMovement.rows[0].id, reversalId, reversalDate, req.user?.id ?? null, reversal.reason,
      );
      await assertCashLedgerBalancesMatchLegacy(client, affected);
    } else if (entity.data === "VendorLedgerEntry") {
      await client.query(`
        INSERT INTO "VendorLedgerEntry" (
          "id","vendorId","custodyId","userId","kind","state","isReversal","amountPaise",
          "date","reference","note","reversesId","idempotencyKey","createdAt"
        ) VALUES ($1,$2,$3,$4,$5,'POSTED',true,$6,$7::date,$8,$9,$10,$11,CURRENT_TIMESTAMP)
      `, [
        `vendor-entry-reverse-${randomUUID()}`, original.vendorId, original.custodyId,
        req.user?.id, original.kind, original.amountPaise, reversalDate,
        original.reference, reversal.reason, original.id, `reversal-post:${reversalId}`,
      ]);
      if (original.kind === "CASH_PAYMENT") {
        await client.query(`
          INSERT INTO "CustodyEntry" (
            "id","custodyId","direction","amountPaise","reason","linkedRecord",
            "counterparty","purpose","note","date","createdAt","updatedAt"
          ) VALUES ($1,$2,'in',$3,'reversal',$4,$5,'Reversal of vendor cash payment',$6,$7::date,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
        `, [
          `entry-${randomUUID()}`, original.custodyId, original.amountPaise, reversalId,
          original.vendorId, reversal.reason, reversalDate,
        ]);
        const cashMovement = await client.query(
          `SELECT "id" FROM "CashMovement" WHERE "sourceType"='VENDOR_LEDGER_ENTRY' AND "sourceId"=$1`,
          [original.id],
        );
        if (!cashMovement.rowCount) throw new Error("Cash payment has no source lot movement; run the cash-ledger catch-up");
        const affected = await reverseCashMovement(
          client, cashMovement.rows[0].id, reversalId, reversalDate, req.user?.id ?? null, reversal.reason,
        );
        await assertCashLedgerBalancesMatchLegacy(client, affected);
      }
    } else if (entity.data === "CustodyMovement") {
      for (const entry of originals) {
        await client.query(`
          INSERT INTO "CustodyEntry" (
            "id","custodyId","direction","amountPaise","reason","linkedRecord",
            "counterparty","purpose","note","date","createdAt","updatedAt"
          ) VALUES ($1,$2,$3,$4,'reversal',$5,$6,$7,$8,$9::date,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
        `, [
          `entry-${randomUUID()}`, entry.custodyId, entry.direction === "in" ? "out" : "in",
          entry.amountPaise, reversalId, entry.counterparty, entry.purpose, reversal.reason, reversalDate,
        ]);
      }
      const linkedRecord = original.linkedRecord ?? original.id;
      const cashMovement = await client.query(
        `SELECT "id" FROM "CashMovement" WHERE "sourceType"='CUSTODY_MOVEMENT' AND "sourceId"=$1`,
        [linkedRecord],
      );
      if (!cashMovement.rowCount) throw new Error("Custody movement has no source lot movement; run the cash-ledger catch-up");
      const affected = await reverseCashMovement(
        client, cashMovement.rows[0].id, reversalId, reversalDate, req.user?.id ?? null, reversal.reason,
      );
      await assertCashLedgerBalancesMatchLegacy(client, affected);
    } else if (entity.data === "CashDistribution") {
      await client.query(`
        INSERT INTO "CashDistributionReversal" ("id","distributionId","reversalId","amountPaise","date","createdAt")
        VALUES ($1,$2,$3,$4,$5::date,CURRENT_TIMESTAMP)
      `, [`distribution-reversal-${randomUUID()}`, original.id, reversalId, original.amountPaise, reversalDate]);
      const cashMovement = await client.query(
        `SELECT "id" FROM "CashMovement" WHERE "sourceType"='CASH_DISTRIBUTION' AND "sourceId"=$1`,
        [original.id],
      );
      if (!cashMovement.rowCount) throw new Error("Cash distribution has no source lot movement; run the cash-ledger catch-up");
      const affected = await reverseCashMovement(
        client, cashMovement.rows[0].id, reversalId, reversalDate, req.user?.id ?? null, reversal.reason,
      );
      await assertCashLedgerBalancesMatchLegacy(client, affected);
    }

    await client.query(`
      UPDATE "Reversal"
      SET "state"='APPROVED',"reviewedById"=$2,"reviewedAt"=CURRENT_TIMESTAMP,
        "resolutionNote"=$3,"updatedAt"=CURRENT_TIMESTAMP
      WHERE "id"=$1 AND "state"='REQUESTED'
    `, [reversalId, req.user?.id, parsed.data.reason ?? null]);
    await audit(req.user?.id, "APPROVE_REVERSAL", reversal.entityType, reversal.entityId, {
      state: "REQUESTED",
    }, {
      state: "APPROVED",
      reversalId,
      effectiveDate: reversalDate,
    }, req.ip, client);
    await client.query("COMMIT");
    return res.json({ id: reversalId, state: "APPROVED" });
  } catch (error) {
    await client.query("ROLLBACK");
    const message = error instanceof Error ? error.message : "Unable to approve reversal";
    return res.status(isMoneyConflict(error) || (error as { code?: string }).code === "23505" ? 409 : 400)
      .json({
        error: message,
        ...(isMoneyConflict(error) ? error.details : {}),
      });
  } finally {
    client.release();
  }
});

app.get("/custody/:id/opening-balance", requireRole("OWNER", "CEO", "ACCOUNTS"), async (req, res) => {
  const opening = (await pool.query(
    `SELECT "id","direction","amountPaise","asOfDate","note","state" FROM "OpeningBalance" WHERE "custodyId"=$1 AND "state"='ACTIVE' LIMIT 1`,
    [req.params.id],
  )).rows[0];
  const balance = (await pool.query(`
    SELECT
      COALESCE((SELECT SUM("amountPaise") FROM "CustodyEntry" WHERE "custodyId"=$1 AND "direction"='in' AND "reason"<>'distribution'),0)
      - COALESCE((SELECT SUM("amountPaise") FROM "CustodyEntry" WHERE "custodyId"=$1 AND "direction"='out' AND "reason"<>'distribution'),0)
      + COALESCE((SELECT SUM("amountPaise") FROM "CashDistribution" WHERE "custodyId"=$1 AND "acknowledged"=true),0)
      - COALESCE((SELECT SUM(dr."amountPaise") FROM "CashDistributionReversal" dr JOIN "CashDistribution" d ON d."id"=dr."distributionId"       WHERE d."custodyId"=$1 AND d."acknowledged"=true),0)
      AS balance
  `, [req.params.id])).rows[0].balance;
  res.json({
    active: opening ? { ...opening, amountPaise: BigInt(opening.amountPaise).toString(), asOfDate: businessDateFrom(opening.asOfDate) } : null,
    currentBalancePaise: BigInt(balance).toString(),
  });
});

app.post("/custody/:id/opening-balance", requireRole("OWNER", "ACCOUNTS"), async (req, res) => {
  const parsed = z.object({
    direction: z.enum(["TO_TAKE", "TO_PAY"]),
    amountPaise: z.number().int().nonnegative(),
    asOfDate: z.string().refine(isValidDateInput),
    note: z.string().trim().optional(),
    idempotencyKey: z.string().uuid(),
  }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json(parsed.error.flatten());
  if (parsed.data.asOfDate > businessDateNow()) return res.status(400).json({ error: "Opening balance cannot be future dated" });
  const custodyId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const idem = await pool.query(`SELECT "id","state" FROM "OpeningBalance" WHERE "idempotencyKey"=$1`, [parsed.data.idempotencyKey]);
  if (idem.rowCount) return res.status(200).json({ id: idem.rows[0].id, state: idem.rows[0].state, idempotent: true });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await assertDayOpen(client, parsed.data.amountPaise === 0 ? businessDateNow() : parsed.data.asOfDate);
    await lockCustodyAccounts(client, [custodyId]);
    const custodyAccount = await client.query(
      `SELECT "name" FROM "CustodyAccount" WHERE "id"=$1 AND "active"=true FOR SHARE`,
      [custodyId],
    );
    if (!custodyAccount.rowCount) throw new Error("Cash account not found or inactive");
    const isHomeOfficeAccount = /home|office/i.test(custodyAccount.rows[0].name);
    if (isHomeOfficeAccount && parsed.data.direction === "TO_PAY") {
      throw new MoneyConflictError("TO_PAY openings require Owner review and cannot create negative Home or Office cash lots");
    }
    const old = (await client.query(`SELECT * FROM "OpeningBalance" WHERE "custodyId"=$1 AND "state"='ACTIVE' LIMIT 1`, [custodyId])).rows[0];
    if (isHomeOfficeAccount && old) {
      throw new MoneyConflictError("An active Home or Office opening cannot be replaced without an approved reversal");
    }
    if (parsed.data.amountPaise === 0) {
      if (!old) { await client.query("ROLLBACK"); return res.status(404).json({ error: "No active opening balance" }); }
      await client.query(`UPDATE "OpeningBalance" SET "state"='REVERSED' WHERE "id"=$1`, [old.id]);
      await client.query(`INSERT INTO "CustodyEntry" ("id","custodyId","direction","amountPaise","reason","linkedRecord","date","createdAt","updatedAt") VALUES ($1,$2,$3,$4,'opening-reversal',$5,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`, [`entry-${randomUUID()}`, custodyId, old.direction === "TO_TAKE" ? "out" : "in", old.amountPaise, old.id]);
      await client.query(`INSERT INTO "AuditLog" ("id","userId","action","entity","entityId","beforeJson","afterJson","ip","timestamp") VALUES (gen_random_uuid()::text,$1,'CLEAR_CUSTODY_OPENING','OpeningBalance',$2,$3,$4,$5,CURRENT_TIMESTAMP)`, [req.user?.id ?? null, old.id, JSON.stringify(old), JSON.stringify({ state: "REVERSED" }), req.ip ?? null]);
      await client.query("COMMIT");
      return res.status(200).json({ reversedId: old.id });
    }
    const pending = await requiresOpeningApproval(client, parsed.data.asOfDate, parsed.data.amountPaise);
    const openingId = `opening-${randomUUID()}`;
    if (old) {
      await client.query(`UPDATE "OpeningBalance" SET "state"='REVERSED' WHERE "id"=$1`, [old.id]);
      await client.query(`INSERT INTO "CustodyEntry" ("id","custodyId","direction","amountPaise","reason","linkedRecord","date","createdAt","updatedAt") VALUES ($1,$2,$3,$4,'opening-reversal',$5,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`, [`entry-${randomUUID()}`, custodyId, old.direction === "TO_TAKE" ? "out" : "in", old.amountPaise, old.id]);
    }
    await client.query(
      `INSERT INTO "OpeningBalance" ("id","custodyId","direction","amountPaise","asOfDate","note","state","reversesId","createdById","idempotencyKey","createdAt")
       VALUES ($1,$2,$3,$4,$5::date,$6,$7::"OpeningBalanceState",$8,$9,$10,CURRENT_TIMESTAMP)`,
      [openingId, custodyId, parsed.data.direction, parsed.data.amountPaise.toString(), parsed.data.asOfDate, parsed.data.note ?? null, pending ? "PENDING_APPROVAL" : "ACTIVE", old?.id ?? null, req.user?.id ?? null, parsed.data.idempotencyKey],
    );
    if (!pending) {
      await client.query(`INSERT INTO "CustodyEntry" ("id","custodyId","direction","amountPaise","reason","linkedRecord","date","createdAt","updatedAt") VALUES ($1,$2,$3,$4,'opening',$5,$6::date,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`, [`entry-${randomUUID()}`, custodyId, parsed.data.direction === "TO_TAKE" ? "in" : "out", parsed.data.amountPaise.toString(), openingId, parsed.data.asOfDate]);
      if (isHomeOfficeAccount) {
        const accountId = await shadowAccountForCustody(client, custodyId);
        const lotId = `cash-lot-opening-${openingId}`;
        const amountPaise = BigInt(parsed.data.amountPaise);
        await createCashLot(client, {
          id: lotId,
          sourceType: "OPENING",
          sourceId: openingId,
          sourceDate: parsed.data.asOfDate,
          amountPaise,
          attributionState: "ATTRIBUTED",
          createdById: req.user?.id ?? null,
        });
        await postCashMovement(client, {
          id: `cash-movement-opening-${openingId}`,
          type: "OPENING",
          effectiveDate: parsed.data.asOfDate,
          toAccountId: accountId,
          sourceType: "OPENING_BALANCE",
          sourceId: openingId,
          amountPaise,
          purpose: parsed.data.note ?? "Opening balance",
          userId: req.user?.id ?? null,
          idempotencyKey: `opening:${openingId}`,
          incoming: [{ lotId, amountPaise }],
          eventState: "ACKNOWLEDGED",
        });
        await assertCashLedgerBalancesMatchLegacy(client, [custodyId]);
      }
    }
    await client.query(`INSERT INTO "AuditLog" ("id","userId","action","entity","entityId","beforeJson","afterJson","ip","timestamp") VALUES (gen_random_uuid()::text,$1,'SET_CUSTODY_OPENING','OpeningBalance',$2,$3,$4,$5,CURRENT_TIMESTAMP)`, [
      req.user?.id ?? null,
      openingId,
      JSON.stringify(old ?? null),
      JSON.stringify({
        custodyId,
        direction: parsed.data.direction,
        amountPaise: parsed.data.amountPaise,
        asOfDate: parsed.data.asOfDate,
        note: parsed.data.note ?? null,
        state: pending ? "PENDING_APPROVAL" : "ACTIVE",
      }),
      req.ip ?? null,
    ]);
    await client.query("COMMIT");
    res.status(pending ? 202 : 200).json({ id: openingId, state: pending ? "PENDING_APPROVAL" : "ACTIVE" });
  } catch (error: any) {
    await client.query("ROLLBACK");
    res.status(isMoneyConflict(error) ? 409 : 400).json({ error: error.message });
  } finally { client.release(); }
});

app.post("/custody/transfers", requireRole("OWNER", "ACCOUNTS"), async (req, res) => {
  const parsed = z.object({
    fromCustodyId: z.string(),
    toCustodyId: z.string().optional(),
    externalDestination: z.string().trim().min(1).max(120).optional(),
    partyId: z.string().min(1).optional(),
    amountPaise: z.number().int().positive(),
    date: z.string().refine(isValidDateInput),
    purpose: z.string().trim().min(1).max(120).optional(),
    note: z.string().trim().max(500).optional(),
    idempotencyKey: z.string().uuid(),
  }).superRefine((movement, context) => {
    if (movement.toCustodyId && (movement.externalDestination || movement.partyId)) {
      context.addIssue({ code: "custom", message: "Choose a cash ledger or an external party, not both", path: ["toCustodyId"] });
    } else if (movement.externalDestination && movement.partyId) {
      context.addIssue({ code: "custom", message: "Choose a party or free-text destination, not both", path: ["partyId"] });
    } else if (!movement.toCustodyId && !movement.externalDestination && !movement.partyId) {
      context.addIssue({ code: "custom", message: "Select a destination or party", path: ["toCustodyId"] });
    } else if ((movement.externalDestination || movement.partyId) && !movement.purpose) {
      context.addIssue({ code: "custom", message: "A purpose is required for cash paid outside custody", path: ["purpose"] });
    }
  }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json(parsed.error.flatten());
  if (parsed.data.fromCustodyId === parsed.data.toCustodyId) return res.status(400).json({ error: "Source and destination must differ" });
  if (parsed.data.date > businessDateNow()) return res.status(400).json({ error: "Transfer cannot be future dated" });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`custody-movement:${parsed.data.idempotencyKey}`]);
    const linkedRecord = `custody-transfer:${parsed.data.idempotencyKey}`;
    const previous = await client.query(`SELECT "linkedRecord" FROM "CustodyEntry" WHERE "linkedRecord"=$1 LIMIT 1`, [linkedRecord]);
    if (previous.rowCount) {
      await client.query("COMMIT");
      return res.status(200).json({ linkedRecord: previous.rows[0].linkedRecord, idempotent: true });
    }
    const custodyIds = [parsed.data.fromCustodyId, ...(parsed.data.toCustodyId ? [parsed.data.toCustodyId] : [])];
    await lockCustodyAccounts(client, custodyIds);
    const custodyAccounts = await client.query(
      `SELECT "id","name" FROM "CustodyAccount" WHERE "id"=ANY($1::text[]) AND "active"=true FOR SHARE`,
      [custodyIds],
    );
    if (custodyAccounts.rowCount !== custodyIds.length) throw new Error("A cash account was not found or is inactive");
    const sourceAccount = custodyAccounts.rows.find((account) => account.id === parsed.data.fromCustodyId);
    const destinationAccount = parsed.data.toCustodyId
      ? custodyAccounts.rows.find((account) => account.id === parsed.data.toCustodyId)
      : undefined;
    const party = parsed.data.partyId
      ? await client.query(`SELECT "id","name" FROM "Party" WHERE "id"=$1 AND "active"=true FOR SHARE`, [parsed.data.partyId])
      : undefined;
    if (parsed.data.partyId && !party?.rowCount) throw new Error("Party not found or inactive");
    await assertDayOpen(client, parsed.data.date);
    const source = await assertCustodyBalanceAfterOutflow(
      client,
      parsed.data.fromCustodyId,
      parsed.data.date,
      BigInt(parsed.data.amountPaise),
    );
    const isCustodyTransfer = Boolean(destinationAccount);
    const isHomeOfficeTransit = Boolean(destinationAccount && /home|office/i.test(destinationAccount.name));
    const purpose = parsed.data.purpose ?? "Custody transfer";
    await client.query(`
      INSERT INTO "CustodyEntry" (
        "id","custodyId","direction","amountPaise","reason","linkedRecord","counterparty","purpose","note","date","createdAt","updatedAt"
      ) VALUES ($1,$2,'out',$3,$4,$5,$6,$7,$8,$9::date,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
    `, [
      `entry-${randomUUID()}`, parsed.data.fromCustodyId, parsed.data.amountPaise.toString(),
      isCustodyTransfer ? "custody-transfer" : "cash-disbursement", linkedRecord,
      destinationAccount?.name ?? party?.rows[0]?.name ?? parsed.data.externalDestination, purpose,
      parsed.data.note ?? null, parsed.data.date,
    ]);
    if (destinationAccount && sourceAccount && !isHomeOfficeTransit) {
      await client.query(`
        INSERT INTO "CustodyEntry" (
          "id","custodyId","direction","amountPaise","reason","linkedRecord","counterparty","purpose","note","date","createdAt","updatedAt"
        ) VALUES ($1,$2,'in',$3,'custody-transfer',$4,$5,$6,$7,$8::date,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
      `, [
        `entry-${randomUUID()}`, parsed.data.toCustodyId, parsed.data.amountPaise.toString(),
        linkedRecord, sourceAccount.name, purpose, parsed.data.note ?? null, parsed.data.date,
      ]);
    }
    const sourceLedgerId = await shadowAccountForCustody(client, parsed.data.fromCustodyId);
    const sourceLots = await allocateCashLots(
      client,
      sourceLedgerId,
      parsed.data.date,
      BigInt(parsed.data.amountPaise),
    );
    const targetLedgerId = parsed.data.toCustodyId
      ? await shadowAccountForCustody(client, parsed.data.toCustodyId)
      : null;
    await postCashMovement(client, {
      id: `cash-movement-${linkedRecord}`,
      type: isCustodyTransfer ? "TRANSFER" : "PAYMENT",
      effectiveDate: parsed.data.date,
      fromAccountId: sourceLedgerId,
      toAccountId: targetLedgerId,
      sourceType: "CUSTODY_MOVEMENT",
      sourceId: linkedRecord,
      partyId: party?.rows[0]?.id ?? null,
      amountPaise: BigInt(parsed.data.amountPaise),
      purpose,
      counterpartySnapshot: destinationAccount?.name ?? party?.rows[0]?.name ?? parsed.data.externalDestination ?? null,
      userId: req.user?.id ?? null,
      idempotencyKey: `custody-transfer:${parsed.data.idempotencyKey}`,
      out: sourceLots,
      incoming: isCustodyTransfer && !isHomeOfficeTransit ? sourceLots : [],
      eventState: isHomeOfficeTransit ? "IN_TRANSIT" : "ACKNOWLEDGED",
    });
    await assertCashLedgerBalancesMatchLegacy(
      client,
      [parsed.data.fromCustodyId, ...(parsed.data.toCustodyId && !isHomeOfficeTransit ? [parsed.data.toCustodyId] : [])],
    );
    await client.query(`
      INSERT INTO "AuditLog" ("id","userId","action","entity","entityId","beforeJson","afterJson","ip","timestamp")
      VALUES (gen_random_uuid()::text,$1,$2,'CustodyMovement',$3,$4,$5,$6,CURRENT_TIMESTAMP)
    `, [
      req.user?.id ?? null, isCustodyTransfer ? "CUSTODY_TRANSFER" : "CASH_DISBURSEMENT",
      linkedRecord, JSON.stringify({ fromCustodyId: parsed.data.fromCustodyId, sourceBalancePaise: source.toString() }),
      JSON.stringify({
        toCustodyId: parsed.data.toCustodyId ?? null,
        partyId: party?.rows[0]?.id ?? null,
        externalDestination: parsed.data.externalDestination ?? null,
        purpose,
        amountPaise: parsed.data.amountPaise,
        date: parsed.data.date,
        note: parsed.data.note ?? null,
      }),
      req.ip ?? null,
    ]);
    await client.query("COMMIT");
    res.status(201).json({
      linkedRecord,
      amountPaise: parsed.data.amountPaise.toString(),
      type: isCustodyTransfer ? "TRANSFER" : "DISBURSEMENT",
      state: isHomeOfficeTransit ? "IN_TRANSIT" : "POSTED",
    });
  } catch (error: any) {
    await client.query("ROLLBACK");
    res.status(isMoneyConflict(error) ? 409 : 400).json({ error: error.message });
  } finally { client.release(); }
});

app.post("/custody/transfers/:id/acknowledge", requireRole("OWNER", "ACCOUNTS"), async (req, res) => {
  const parsed = z.object({ acknowledgement: z.string().trim().min(2).max(500) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json(parsed.error.flatten());
  const linkedRecord = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await client.query(`
      SELECT movement.* FROM "CashMovement" movement
      JOIN LATERAL (
        SELECT "state" FROM "CashMovementEvent" event
        WHERE event."movementId"=movement."id"
        ORDER BY event."createdAt" DESC,event."id" DESC LIMIT 1
      ) state ON state."state"='IN_TRANSIT'
      WHERE movement."sourceType"='CUSTODY_MOVEMENT' AND movement."sourceId"=$1
      FOR UPDATE OF movement
    `, [linkedRecord]);
    if (!result.rowCount) throw new MoneyConflictError("In-transit cash transfer was not found");
    const movement = result.rows[0];
    if (!movement.fromAccountId || !movement.toAccountId) throw new Error("Transfer account mapping is incomplete");
    const custodyIds = await client.query(
      `SELECT "id","legacyCustodyId" FROM "CashLedgerAccount" WHERE "id"=ANY($1::text[])`,
      [[movement.fromAccountId, movement.toAccountId]],
    );
    const legacyByLedger = new Map(custodyIds.rows.map((row) => [row.id as string, row.legacyCustodyId as string | null]));
    const sourceCustodyId = legacyByLedger.get(movement.fromAccountId) ?? null;
    const destinationCustodyId = legacyByLedger.get(movement.toAccountId) ?? null;
    if (!sourceCustodyId || !destinationCustodyId) throw new Error("Transfer references an unmapped custody account");
    const legacyIds = [sourceCustodyId, destinationCustodyId];
    await lockCustodyAccounts(client, legacyIds);
    await assertDayOpen(client, businessDateNow());
    const source = await client.query(`SELECT "name" FROM "CustodyAccount" WHERE "id"=$1`, [sourceCustodyId]);
    const outLots = await client.query(`
      SELECT "lotId","amountPaise" FROM "MovementLot"
      WHERE "movementId"=$1 AND "accountId"=$2 AND "side"='OUT'
      ORDER BY "lotId"
    `, [movement.id, movement.fromAccountId]);
    for (const lot of outLots.rows) {
      await client.query(`
        INSERT INTO "MovementLot" ("movementId","lotId","accountId","side","amountPaise")
        VALUES ($1,$2,$3,'IN',$4)
      `, [movement.id, lot.lotId, movement.toAccountId, String(lot.amountPaise)]);
    }
    await client.query(`
      INSERT INTO "CustodyEntry" (
        "id","custodyId","direction","amountPaise","reason","linkedRecord","counterparty",
        "purpose","note","date","createdAt","updatedAt"
      ) VALUES ($1,$2,'in',$3,'custody-transfer',$4,$5,$6,$7,$8::date,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
    `, [
      `entry-${randomUUID()}`, destinationCustodyId, String(movement.amountPaise), linkedRecord,
      source.rows[0].name,
      movement.purpose, parsed.data.acknowledgement, businessDateNow(),
    ]);
    await client.query(`
      INSERT INTO "CashMovementEvent" ("id","movementId","state","actorId","reason","createdAt")
      VALUES ($1,$2,'ACKNOWLEDGED',$3,$4,clock_timestamp())
    `, [`${movement.id}:acknowledged:${randomUUID()}`, movement.id, req.user?.id ?? null, parsed.data.acknowledgement]);
    await assertCashLedgerBalancesMatchLegacy(client, legacyIds);
    await client.query("COMMIT");
    return res.json({ linkedRecord, state: "ACKNOWLEDGED" });
  } catch (error) {
    await client.query("ROLLBACK");
    const message = error instanceof Error ? error.message : "Unable to acknowledge cash transfer";
    return res.status(isMoneyConflict(error) ? 409 : 400).json({ error: message });
  } finally {
    client.release();
  }
});

app.post("/custody/transfers/:id/reject", requireRole("OWNER", "ACCOUNTS"), async (req, res) => {
  const parsed = z.object({ reason: z.string().trim().min(2).max(500) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json(parsed.error.flatten());
  const linkedRecord = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await client.query(`
      SELECT movement.* FROM "CashMovement" movement
      JOIN LATERAL (
        SELECT "state" FROM "CashMovementEvent" event
        WHERE event."movementId"=movement."id"
        ORDER BY event."createdAt" DESC,event."id" DESC LIMIT 1
      ) state ON state."state"='IN_TRANSIT'
      WHERE movement."sourceType"='CUSTODY_MOVEMENT' AND movement."sourceId"=$1
      FOR UPDATE OF movement
    `, [linkedRecord]);
    if (!result.rowCount) throw new MoneyConflictError("In-transit cash transfer was not found");
    const movement = result.rows[0];
    if (!movement.fromAccountId || !movement.toAccountId) throw new Error("Transfer account mapping is incomplete");
    const accountMappings = await client.query(
      `SELECT "id","legacyCustodyId" FROM "CashLedgerAccount" WHERE "id"=ANY($1::text[])`,
      [[movement.fromAccountId, movement.toAccountId]],
    );
    const legacyByLedger = new Map(accountMappings.rows.map((row) => [row.id as string, row.legacyCustodyId as string | null]));
    const sourceCustodyId = legacyByLedger.get(movement.fromAccountId) ?? null;
    const destinationCustodyId = legacyByLedger.get(movement.toAccountId) ?? null;
    if (!sourceCustodyId || !destinationCustodyId) throw new Error("Transfer references an unmapped custody account");
    const legacyIds = [sourceCustodyId, destinationCustodyId];
    await lockCustodyAccounts(client, legacyIds);
    const effectiveDate = businessDateNow();
    await assertDayOpen(client, effectiveDate);
    const outLots = await client.query(`
      SELECT "lotId","amountPaise" FROM "MovementLot"
      WHERE "movementId"=$1 AND "accountId"=$2 AND "side"='OUT'
      ORDER BY "lotId"
    `, [movement.id, movement.fromAccountId]);
    const restoredLots = outLots.rows.map((row) => ({ lotId: row.lotId, amountPaise: BigInt(row.amountPaise) }));
    await client.query(`
      INSERT INTO "CustodyEntry" (
        "id","custodyId","direction","amountPaise","reason","linkedRecord","counterparty",
        "purpose","note","date","createdAt","updatedAt"
      ) VALUES ($1,$2,'in',$3,'transfer-rejected',$4,$5,$6,$7,$8::date,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
    `, [
      `entry-${randomUUID()}`, sourceCustodyId, String(movement.amountPaise), `${linkedRecord}:rejected`,
      "Transfer returned by recipient", movement.purpose, parsed.data.reason, effectiveDate,
    ]);
    await postCashMovement(client, {
      id: `cash-movement-reject-${movement.id}`,
      type: "REVERSAL",
      effectiveDate,
      toAccountId: movement.fromAccountId,
      sourceType: "TRANSFER_REJECTION",
      sourceId: movement.id,
      amountPaise: BigInt(movement.amountPaise),
      purpose: "Rejected cash transfer",
      counterpartySnapshot: parsed.data.reason,
      userId: req.user?.id ?? null,
      idempotencyKey: `transfer-reject:${movement.id}`,
      reversesId: movement.id,
      incoming: restoredLots,
      eventState: "ACKNOWLEDGED",
    });
    await client.query(`
      INSERT INTO "CashMovementEvent" ("id","movementId","state","actorId","reason","createdAt")
      VALUES ($1,$2,'REJECTED',$3,$4,clock_timestamp())
    `, [`${movement.id}:rejected:${randomUUID()}`, movement.id, req.user?.id ?? null, parsed.data.reason]);
    await assertCashLedgerBalancesMatchLegacy(client, legacyIds);
    await client.query("COMMIT");
    return res.json({ linkedRecord, state: "REJECTED" });
  } catch (error) {
    await client.query("ROLLBACK");
    const message = error instanceof Error ? error.message : "Unable to reject cash transfer";
    return res.status(isMoneyConflict(error) ? 409 : 400).json({ error: message });
  } finally {
    client.release();
  }
});

app.get("/custody", requireRole("OWNER", "CEO", "ACCOUNTS"), async (_req, res) => {
  const result = await pool.query(`
    SELECT c."id",c."name",c."active",
      COALESCE((SELECT "amountPaise" FROM "OpeningBalance" o WHERE o."custodyId"=c."id" AND o."state"='ACTIVE' LIMIT 1),0) AS "openingPaise",
      COALESCE((SELECT SUM(e."amountPaise") FILTER (WHERE e."direction"='in' AND e."reason"<>'distribution') FROM "CustodyEntry" e WHERE e."custodyId"=c."id"),0)
      - COALESCE((SELECT SUM(e."amountPaise") FILTER (WHERE e."direction"='out' AND e."reason"<>'distribution') FROM "CustodyEntry" e WHERE e."custodyId"=c."id"),0)
      + COALESCE((SELECT SUM(d."amountPaise") FROM "CashDistribution" d WHERE d."custodyId"=c."id" AND d."acknowledged"=true),0)
      - COALESCE((SELECT SUM(dr."amountPaise") FROM "CashDistributionReversal" dr JOIN "CashDistribution" d ON d."id"=dr."distributionId" WHERE d."custodyId"=c."id" AND d."acknowledged"=true),0) AS balance
    FROM "CustodyAccount" c ORDER BY c."name"
  `);
  res.json({ items: result.rows.map(({ balance, openingPaise, ...row }) => ({ ...row, openingPaise: BigInt(openingPaise ?? 0).toString(), balancePaise: BigInt(balance).toString() })) });
});

app.get("/cash-ledger/accounts", requireRole("OWNER", "CEO", "ACCOUNTS"), async (_req, res) => {
  const result = await pool.query(`
    SELECT account."id",account."name",account."legacyCustodyId",account."active",
      COALESCE(SUM(CASE WHEN allocation."side"='IN' THEN allocation."amountPaise" ELSE -allocation."amountPaise" END),0) AS balance
    FROM "CashLedgerAccount" account
    LEFT JOIN "MovementLot" allocation ON allocation."accountId"=account."id"
    WHERE account."kind"='CUSTODY'
    GROUP BY account."id"
    ORDER BY account."name"
  `);
  res.json({
    items: result.rows.map((row) => ({
      id: row.legacyCustodyId,
      ledgerId: row.id,
      name: row.name,
      active: row.active,
      balancePaise: BigInt(row.balance).toString(),
    })),
  });
});

app.get("/cash-ledger/accounts/:id/entries", requireRole("OWNER", "CEO", "ACCOUNTS"), async (req, res) => {
  const from = req.query.from;
  const to = req.query.to;
  if ((from !== undefined && !isValidDateInput(from)) || (to !== undefined && !isValidDateInput(to))
    || (typeof from === "string" && typeof to === "string" && from > to)) {
    return res.status(400).json({ error: "Provide a valid date range." });
  }
  const page = Math.max(1, Number(req.query.page) || 1);
  const pageSize = Math.min(200, Math.max(1, Number(req.query.pageSize) || 50));
  const offset = (page - 1) * pageSize;
  const accountResult = await pool.query(`
    SELECT account."id",account."legacyCustodyId",account."name"
    FROM "CashLedgerAccount" account
    WHERE account."legacyCustodyId"=$1 AND account."active"=true AND account."kind"='CUSTODY'
  `, [req.params.id]);
  if (!accountResult.rowCount) return res.status(404).json({ error: "Cash ledger not found" });
  const account = accountResult.rows[0];
  const result = await pool.query(`
    WITH opening AS (
      SELECT COALESCE(SUM(CASE WHEN allocation."side"='IN' THEN allocation."amountPaise" ELSE -allocation."amountPaise" END),0) AS balance
      FROM "MovementLot" allocation
      JOIN "CashMovement" movement ON movement."id"=allocation."movementId"
      WHERE allocation."accountId"=$1 AND $2::date IS NOT NULL AND movement."effectiveDate"<$2::date
    ),
    ledger_lines AS (
      SELECT movement."id",movement."effectiveDate"::date::text AS date,movement."sequence",
        movement."type",allocation."side",
        SUM(allocation."amountPaise") AS amount,
        SUM(CASE WHEN allocation."side"='IN' THEN allocation."amountPaise" ELSE -allocation."amountPaise" END) AS delta,
        movement."purpose",movement."counterpartySnapshot",movement."userId",movement."reversesId",
        COALESCE(state."state",'POSTED') AS state,
        actor."name" AS "userName",
        jsonb_agg(jsonb_build_object(
          'lotId',lot."id",
          'amountPaise',allocation."amountPaise"::text,
          'sourceType',lot."sourceType",
          'sourceLabel',CASE
            WHEN lot."attributionState"='UNATTRIBUTED' THEN 'unattributed'
            WHEN lot."sourceType"='RECEIPT' THEN COALESCE(vendor."displayName",'unattributed')
            WHEN lot."sourceType"='OPENING' THEN 'Opening balance (unattributed)'
            ELSE 'unattributed'
          END,
          'vendorName',vendor."displayName",
          'utr',CASE
            WHEN lot."sourceType"='RECEIPT' THEN COALESCE(bank."utr",'UTR not linked')
            ELSE 'unattributed'
          END
        ) ORDER BY lot."sourceDate",lot."createdAt",lot."id") AS "sourceLots"
      FROM "MovementLot" allocation
      JOIN "CashMovement" movement ON movement."id"=allocation."movementId"
      JOIN "CashLot" lot ON lot."id"=allocation."lotId"
      LEFT JOIN "Vendor" vendor ON vendor."id"=lot."vendorId"
      LEFT JOIN "User" actor ON actor."id"=movement."userId"
      LEFT JOIN LATERAL (
        SELECT transfer."utr"
        FROM "CashReceipt" receipt
        JOIN "Exchange" exchange ON receipt."id"=ANY(exchange."receiptIds")
          AND exchange."vendorId"=receipt."vendorId"
          AND cardinality(exchange."receiptIds")=1 AND cardinality(exchange."transferIds")=1
        JOIN "BankTransfer" transfer ON transfer."id"=exchange."transferIds"[1]
          AND transfer."vendorId"=receipt."vendorId"
        WHERE lot."sourceType"='RECEIPT' AND receipt."id"=lot."sourceId"
        ORDER BY exchange."createdAt",exchange."id" LIMIT 1
      ) bank ON true
      LEFT JOIN LATERAL (
        SELECT event."state" FROM "CashMovementEvent" event
        WHERE event."movementId"=movement."id"
        ORDER BY event."createdAt" DESC,event."id" DESC LIMIT 1
      ) state ON true
      WHERE allocation."accountId"=$1
        AND ($2::date IS NULL OR movement."effectiveDate">=$2::date)
        AND ($3::date IS NULL OR movement."effectiveDate"<=$3::date)
      GROUP BY movement."id",movement."effectiveDate",movement."sequence",movement."type",
        allocation."side",movement."purpose",movement."counterpartySnapshot",movement."userId",
        movement."reversesId",state."state",actor."name"
    ),
    running AS (
      SELECT ledger_lines.*,
        (SELECT balance FROM opening)
          + SUM(ledger_lines.delta) OVER (ORDER BY ledger_lines.date,ledger_lines."sequence") AS "runningBalance",
        COUNT(*) OVER () AS total
      FROM ledger_lines
    )
    SELECT * FROM running
    ORDER BY date DESC,"sequence" DESC
    LIMIT $4 OFFSET $5
  `, [account.id, from ?? null, to ?? null, pageSize, offset]);
  const openingResult = await pool.query(`
    SELECT COALESCE(SUM(CASE WHEN allocation."side"='IN' THEN allocation."amountPaise" ELSE -allocation."amountPaise" END),0) AS balance
    FROM "MovementLot" allocation
    JOIN "CashMovement" movement ON movement."id"=allocation."movementId"
    WHERE allocation."accountId"=$1 AND $2::date IS NOT NULL AND movement."effectiveDate"<$2::date
  `, [account.id, from ?? null]);
  const closingResult = await pool.query(`
    SELECT
      COALESCE((
        SELECT SUM(CASE WHEN allocation."side"='IN' THEN allocation."amountPaise" ELSE -allocation."amountPaise" END)
        FROM "MovementLot" allocation
        JOIN "CashMovement" movement ON movement."id"=allocation."movementId"
        WHERE allocation."accountId"=$1 AND $2::date IS NOT NULL AND movement."effectiveDate"<$2::date
      ),0)
      + COALESCE((
        SELECT SUM(CASE WHEN allocation."side"='IN' THEN allocation."amountPaise" ELSE -allocation."amountPaise" END)
        FROM "MovementLot" allocation
        JOIN "CashMovement" movement ON movement."id"=allocation."movementId"
        WHERE allocation."accountId"=$1
          AND ($2::date IS NULL OR movement."effectiveDate">=$2::date)
          AND ($3::date IS NULL OR movement."effectiveDate"<=$3::date)
      ),0) AS balance
  `, [account.id, from ?? null, to ?? null]);
  const transit = await pool.query(`
    SELECT movement."sourceId" AS id,movement."id" AS "movementId",movement."sourceType",
      movement."effectiveDate"::date::text AS date,movement."amountPaise",
      movement."purpose",movement."counterpartySnapshot",origin."name" AS "fromAccount",
      actor."name" AS "userName",
      COALESCE(jsonb_agg(DISTINCT jsonb_build_object(
        'vendorName',vendor."displayName",
        'sourceLabel',CASE WHEN lot."attributionState"='UNATTRIBUTED' THEN 'unattributed' ELSE COALESCE(vendor."displayName",'unattributed') END
      )) FILTER (WHERE lot."id" IS NOT NULL),'[]'::jsonb) AS "sourceLots"
    FROM "CashMovement" movement
    JOIN LATERAL (
      SELECT event."state" FROM "CashMovementEvent" event
      WHERE event."movementId"=movement."id"
      ORDER BY event."createdAt" DESC,event."id" DESC LIMIT 1
    ) state ON state."state"='IN_TRANSIT'
    LEFT JOIN "CashLedgerAccount" origin ON origin."id"=movement."fromAccountId"
    LEFT JOIN "User" actor ON actor."id"=movement."userId"
    LEFT JOIN "MovementLot" allocation ON allocation."movementId"=movement."id"
      AND allocation."side"='OUT' AND allocation."accountId"=movement."fromAccountId"
    LEFT JOIN "CashLot" lot ON lot."id"=allocation."lotId"
    LEFT JOIN "Vendor" vendor ON vendor."id"=lot."vendorId"
    WHERE movement."toAccountId"=$1
      AND ($2::date IS NULL OR movement."effectiveDate">=$2::date)
      AND ($3::date IS NULL OR movement."effectiveDate"<=$3::date)
    GROUP BY movement."id",movement."effectiveDate",movement."amountPaise",movement."purpose",
      movement."counterpartySnapshot",origin."name",actor."name"
    ORDER BY movement."effectiveDate",movement."sequence"
  `, [account.id, from ?? null, to ?? null]);
  const total = Number(result.rows[0]?.total ?? 0);
  const openingBalance = BigInt(openingResult.rows[0].balance);
  res.json({
    account: { id: account.legacyCustodyId, name: account.name },
    openingBalancePaise: openingBalance.toString(),
    closingBalancePaise: BigInt(closingResult.rows[0].balance).toString(),
    inTransitPaise: transit.rows.reduce((sum, row) => sum + BigInt(row.amountPaise), 0n).toString(),
    inTransit: transit.rows.map((row) => ({
      ...row,
      amountPaise: BigInt(row.amountPaise).toString(),
    })),
    page,
    pageSize,
    total,
    items: result.rows.map((row) => ({
      id: row.id,
      date: row.date,
      type: row.type,
      direction: row.side === "IN" ? "in" : "out",
      amountPaise: BigInt(row.amount).toString(),
      runningPaise: BigInt(row.runningBalance).toString(),
      purpose: row.purpose,
      counterparty: row.counterpartySnapshot,
      userName: row.userName,
      state: row.state,
      reversesId: row.reversesId,
      sourceLots: row.sourceLots,
    })),
  });
});

app.get("/custody/entries", requireRole("OWNER", "CEO", "ACCOUNTS"), async (req, res) => {
  const from = req.query.from;
  const to = req.query.to;
  const hasDateRange = from !== undefined || to !== undefined;
  if (hasDateRange && (!isValidDateInput(from) || !isValidDateInput(to) || from > to)) {
    return res.status(400).json({ error: "Provide a valid start and end date." });
  }
  const result = await pool.query(`
    WITH ledger_entries AS (
      SELECT d."id",d."date",d."custodyId",c."name" AS "custodyName",'in' AS "direction",
        d."amountPaise",'distribution' AS "reason",d."receiptId" AS "reference",
        d."handedTo",d."acknowledgement",NULL::text AS "counterparty",
        NULL::text AS "purpose",NULL::text AS "note",
        CASE WHEN d."acknowledged" THEN 'ACKNOWLEDGED' ELSE d."state"::text END AS "state",
        d."createdAt"
      FROM "CashDistribution" d
      JOIN "CustodyAccount" c ON c."id"=d."custodyId"
      UNION ALL
      SELECT e."id",e."date",e."custodyId",c."name" AS "custodyName",
        e."direction",e."amountPaise",e."reason",e."linkedRecord" AS "reference",
        NULL AS "handedTo",NULL AS "acknowledgement",e."counterparty",e."purpose",e."note",
        'POSTED' AS "state",e."createdAt"
      FROM "CustodyEntry" e
      JOIN "CustodyAccount" c ON c."id"=e."custodyId"
      WHERE e."reason"<>'distribution'
      UNION ALL
      SELECT dr."id",dr."date",d."custodyId",c."name" AS "custodyName",'out' AS "direction",
        dr."amountPaise",'distribution-reversal' AS "reason",d."receiptId" AS "reference",
        NULL AS "handedTo",NULL AS "acknowledgement",'Vendor distribution reversal' AS "counterparty",
        NULL AS "purpose",NULL AS "note",'POSTED' AS "state",dr."createdAt"
      FROM "CashDistributionReversal" dr
      JOIN "CashDistribution" d ON d."id"=dr."distributionId"
      JOIN "CustodyAccount" c ON c."id"=d."custodyId"
    ),
    entries_with_balance AS (
      SELECT ledger_entries.*,
        SUM(CASE WHEN ledger_entries."state" IN ('ACKNOWLEDGED','POSTED')
          THEN CASE WHEN ledger_entries."direction"='in' THEN ledger_entries."amountPaise" ELSE -ledger_entries."amountPaise" END
          ELSE 0 END)
        OVER (
          PARTITION BY ledger_entries."custodyId"
          ORDER BY ledger_entries."date",ledger_entries."createdAt",ledger_entries."id"
          ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
        ) AS "runningPaise"
      FROM ledger_entries
    )
    SELECT entries."id",entries."date",entries."custodyId",entries."custodyName",
      entries."direction",entries."amountPaise",entries."reason",entries."reference",
      entries."handedTo",entries."acknowledgement",entries."counterparty",
      entries."purpose",entries."note",entries."state",entries."runningPaise"
    FROM entries_with_balance entries
    WHERE ($1::date IS NULL OR entries."date">=$1::date)
      AND ($2::date IS NULL OR entries."date"<$2::date+INTERVAL '1 day')
    ORDER BY entries."date" DESC,entries."createdAt" DESC,entries."id" DESC
  `, [hasDateRange ? from : null, hasDateRange ? to : null]);
  res.json({
    items: result.rows.map((row) => ({
      ...row,
      amountPaise: BigInt(row.amountPaise).toString(),
      runningPaise: BigInt(row.runningPaise).toString(),
    })),
  });
});

registerLedgerWorkflowRoutes(app, pool, requireRole, audit);

if (webDistDir) {
  app.use(express.static(webDistDir, { index: false }));
  app.get(/.*/, (req, res, next) => {
    if (res.locals.apiRequest) return res.status(404).json({ error: "Not found" });
    res.sendFile("index.html", { root: webDistDir }, next);
  });
}

app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  console.error(err);
  res.status(500).json({ error: "Internal server error" });
});

const port = Number(process.env.PORT ?? 3001);
if (require.main === module) app.listen(port, () => console.log(`Swift Ledger API listening on ${port}`));

export { app, pool };
