import "dotenv/config";
import pg from "pg";
import bcrypt from "bcryptjs";

const { Pool } = pg;

async function main() {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const now = new Date();
  const ownerPasswordHash = process.env.SEED_OWNER_PASSWORD
    ? await bcrypt.hash(process.env.SEED_OWNER_PASSWORD, 12)
    : "$2b$12$seed-placeholder";

  await pool.query(`
    INSERT INTO "User" ("id","email","passwordHash","name","role","totpEnabled","active","createdAt","updatedAt")
    VALUES ('seed-owner','owner@swiftstrips.in',$1,'Owner','OWNER',false,true,$2,$2)
    ON CONFLICT ("email") DO UPDATE SET "passwordHash"=EXCLUDED."passwordHash","updatedAt"=CURRENT_TIMESTAMP
  `, [ownerPasswordHash, now]);

  await pool.query(`
    INSERT INTO "BankAccount" ("id","name","bankName","accountNo","active","createdAt","updatedAt")
    VALUES
      ('bank-primary','Primary operating account','HDFC','000000000001',true,$1,$1),
      ('bank-secondary','Secondary operating account','SBI','000000000002',true,$1,$1)
    ON CONFLICT ("bankName","accountNo") DO NOTHING
  `, [now]);

  await pool.query(`
    INSERT INTO "CustodyAccount" ("id","name","owner","kind","active","createdAt","updatedAt")
    VALUES
      ('custody-office','Office Cash Box','Office Custodian','OFFICE',true,$1,$1),
      ('custody-home','Home Custody','Owner','HOME',true,$1,$1),
      ('custody-travel','Named Custodian','Travel Custodian','CUSTODIAN',true,$1,$1),
      ('custody-pool','Cash Pool','Accounts','POOL',true,$1,$1)
    ON CONFLICT ("name") DO NOTHING
  `, [now]);

  for (let i = 1; i <= 5; i++) {
    await pool.query(`
      INSERT INTO "Vendor" ("id","name","phone","bankHolder","bankName","accountNoEncrypted","accountNoLast4","ifsc","status","createdAt","updatedAt")
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$10)
      ON CONFLICT ("phone") DO NOTHING
    `, [
      `vendor-${i}`,
      i === 1 ? "Vendor A" : i === 2 ? "Vendor B" : `Vendor ${i}`,
      `987650000${i}`,
      `Vendor ${i} Account`,
      "HDFC",
      "encrypted-placeholder",
      String(1000 + i).slice(-4),
      "HDFC0001234",
      i === 4 ? "DISPUTED" : "ACTIVE",
      now,
    ]);
  }

  await pool.query(`
    INSERT INTO "BankTransfer" ("id","vendorId","bankAccountId","userId","date","amountPaise","utr","purpose","invoiceNo","state","idempotencyKey","createdAt","updatedAt")
    VALUES
      ('transfer-a','vendor-1','bank-primary','seed-owner',$1,2000000,'UTR-A-001','Site expenses','INV-A-001','POSTED','seed-transfer-a',$1,$1),
      ('transfer-b','vendor-2','bank-primary','seed-owner',$1,100000,'Wages','Wages','INV-B-001','POSTED','seed-transfer-b',$1,$1)
    ON CONFLICT ("idempotencyKey") DO NOTHING
  `, [new Date(Date.now() - 20 * 86400000)]);

  await pool.query(`
    INSERT INTO "CashReceipt" ("id","vendorId","userId","date","amountPaise","receivedBy","purpose","state","idempotencyKey","createdAt","updatedAt")
    VALUES
      ('receipt-a','vendor-1','seed-owner',$1,2000000,'Owner','Site expenses','FULLY_DISTRIBUTED','seed-receipt-a',$1,$1),
      ('receipt-b','vendor-2','seed-owner',$1,150000,'Accounts','Wages','PARTLY_DISTRIBUTED','seed-receipt-b',$1,$1)
    ON CONFLICT ("idempotencyKey") DO NOTHING
  `, [new Date(Date.now() - 19 * 86400000)]);

  await pool.query(`
    INSERT INTO "CashDistribution" ("id","receiptId","custodyId","amountPaise","date","handedTo","acknowledged","state","idempotencyKey","createdAt","updatedAt")
    VALUES
      ('dist-office','receipt-a','custody-office',1500000,$1,'Office Custodian',true,'ACKNOWLEDGED','seed-dist-office',$1,$1),
      ('dist-home','receipt-a','custody-home',500000,$1,'Owner',true,'ACKNOWLEDGED','seed-dist-home',$1,$1)
    ON CONFLICT ("idempotencyKey") DO NOTHING
  `, [now]);

  for (let i = 1; i <= 200; i++) {
    await pool.query(`
      INSERT INTO "AuditLog" ("id","userId","action","entity","entityId","timestamp")
      VALUES ($1,'seed-owner','SEED_ENTRY','TestEntry',$1,$2)
      ON CONFLICT ("id") DO NOTHING
    `, [`seed-log-${i}`, new Date(now.getTime() - i * 86400000 / 3)]);
  }

  await pool.end();
  console.log("Seeded 5 vendors, 3 custody accounts, 2 bank accounts, and 200 audit entries.");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
