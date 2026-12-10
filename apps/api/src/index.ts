import express, { NextFunction, Request, Response } from "express";
import cors from "cors";
import helmet from "helmet";
import cookieParser from "cookie-parser";
import { z } from "zod";
import { describeVendorBalance, distributionRemainder, formatInr, vendorNet } from "./ledger";

const app = express();
app.use(helmet());
app.use(cors({ origin: process.env.WEB_ORIGIN ?? "http://localhost:5173", credentials: true }));
app.use(express.json({ limit: "1mb" }));
app.use(cookieParser());

export type Role = "OWNER" | "CEO" | "ACCOUNTS";

declare global {
  namespace Express {
    interface Request {
      user?: { id: string; role: Role; email: string };
    }
  }
}

const demoUser: Express.Request["user"] = { id: "demo-owner", role: "OWNER", email: "owner@swiftstrips.in" };

const vendors = [
  { id: "vendor-a", name: "Vendor A", status: "ACTIVE", netPaise: 0n },
  { id: "vendor-b", name: "Vendor B", status: "ACTIVE", netPaise: 500n * -1n },
];

function requireRole(...roles: Role[]) {
  return (req: Request, res: Response, next: NextFunction) => {
    req.user = demoUser;
    if (!req.user || !roles.includes(req.user.role)) return res.status(403).json({ error: "Forbidden" });
    next();
  };
}

app.get("/health", (_req, res) => res.json({ status: "ok", timestamp: new Date().toISOString() }));

app.post("/auth/login", (req, res) => {
  const schema = z.object({ email: z.string().email(), password: z.string().min(8) });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json(parsed.error.flatten());
  res.json({ requiresTotp: true, totpSetupRequired: false });
});

app.get("/dashboard/summary", requireRole("OWNER", "CEO", "ACCOUNTS"), (_req, res) => {
  const office = 1700000n;
  const home = 300000n;
  const unallocated = 150000n;
  res.json({
    asOf: new Date().toISOString(),
    vendorsOweUsPaise: "100000",
    weOweVendorsPaise: "50000",
    officePaise: office.toString(),
    homePaise: home.toString(),
    unallocatedPaise: unallocated.toString(),
    exchangesThisMonth: 12,
    vendorPositions: vendors.map((vendor) => ({
      id: vendor.id,
      name: vendor.name,
      netPaise: vendor.netPaise.toString(),
      label: describeVendorBalance(vendor.netPaise),
    })),
  });
});

const transferSchema = z.object({
  vendorId: z.string().min(1),
  date: z.string(),
  amountPaise: z.number().int().positive(),
  utr: z.string().min(6),
  bankAccountId: z.string().min(1),
  purpose: z.string().min(1),
  invoiceNo: z.string().optional(),
  idempotencyKey: z.string().uuid(),
});

app.post("/transfers", requireRole("OWNER", "ACCOUNTS"), (req, res) => {
  const parsed = transferSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json(parsed.error.flatten());
  res.status(201).json({ id: `transfer-${Date.now()}`, balance: describeVendorBalance(vendorNet([parsed.data.amountPaise], [])), amount: formatInr(BigInt(parsed.data.amountPaise)) });
});

const receiptSchema = z.object({
  vendorId: z.string().min(1),
  date: z.string(),
  amountPaise: z.number().int().positive(),
  receivedBy: z.string().min(1),
  purpose: z.string().min(1),
  idempotencyKey: z.string().uuid(),
  distributions: z.array(z.object({ custodyId: z.string(), amountPaise: z.number().int().positive(), handedTo: z.string().min(1) })).optional(),
});

app.post("/receipts", requireRole("OWNER", "ACCOUNTS"), (req, res) => {
  const parsed = receiptSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json(parsed.error.flatten());
  if (parsed.data.distributions) {
    try {
      distributionRemainder(parsed.data.amountPaise, parsed.data.distributions.map((item) => item.amountPaise));
    } catch (error) {
      return res.status(400).json({ error: (error as Error).message });
    }
  }
  res.status(201).json({ id: `receipt-${Date.now()}`, unallocatedPaise: parsed.data.distributions ? 0 : parsed.data.amountPaise });
});

app.post("/entries/:id/reverse", requireRole("OWNER", "ACCOUNTS"), (req, res) => {
  const parsed = z.object({ reason: z.string().min(20), idempotencyKey: z.string().uuid() }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json(parsed.error.flatten());
  res.status(201).json({ id: `reversal-${Date.now()}`, originalId: req.params.id, state: "REQUESTED" });
});

app.get("/vendors", requireRole("OWNER", "CEO", "ACCOUNTS"), (_req, res) => res.json({ items: vendors, page: 1, pageSize: 25, total: vendors.length }));

app.get("/vendors/:id/ledger", requireRole("OWNER", "CEO", "ACCOUNTS"), (req, res) => {
  const vendor = vendors.find((item) => item.id === req.params.id) ?? vendors[0];
  res.json({ vendor: { ...vendor, netPaise: vendor.netPaise.toString() }, status: describeVendorBalance(vendor.netPaise), lines: [] });
});

app.get("/custody", requireRole("OWNER", "CEO", "ACCOUNTS"), (_req, res) => res.json([
  { id: "office", name: "Office Cash Box", balancePaise: "1700000" },
  { id: "home", name: "Home Custody", balancePaise: "300000" },
]));

app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  console.error(err);
  res.status(500).json({ error: "Internal server error" });
});

const port = Number(process.env.PORT ?? 3001);
if (require.main === module) app.listen(port, () => console.log(`Swift Ledger API listening on ${port}`));

export { app };
