import "dotenv/config";
import pg from "pg";
import {
  decryptVendorAccountNo,
  encryptVendorAccountNo,
  hashVendorAccountNo,
  isEncryptedVendorAccountNo,
} from "../src/vendor-account-security";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

async function main() {
  try {
    const table = await pool.query(`SELECT to_regclass('public."Vendor"') AS name`);
    if (!table.rows[0]?.name) return;

    const columns = await pool.query(`
      SELECT "column_name" FROM information_schema.columns
      WHERE "table_schema"='public' AND "table_name"='Vendor'
    `);
    const columnNames = new Set(columns.rows.map((row) => row.column_name));
    if (!columnNames.has("accountNoEncrypted") || !columnNames.has("accountNoLast4")) return;

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`ALTER TABLE "Vendor" ADD COLUMN IF NOT EXISTS "accountNoHashLegacy" TEXT`);
      const vendors = await client.query(`SELECT "id","accountNoEncrypted" FROM "Vendor"`);
      for (const vendor of vendors.rows) {
        const stored = String(vendor.accountNoEncrypted);
        const accountNo = isEncryptedVendorAccountNo(stored) ? decryptVendorAccountNo(stored) : stored;
        const encrypted = isEncryptedVendorAccountNo(stored) ? stored : encryptVendorAccountNo(accountNo);
        const hash = hashVendorAccountNo(accountNo);
        await client.query(
          `UPDATE "Vendor" SET "accountNoEncrypted"=$1,"accountNoHashLegacy"=$2 WHERE "id"=$3`,
          [encrypted, hash, vendor.id],
        );
      }
      const duplicate = await client.query(`
        SELECT 1 FROM "Vendor"
        GROUP BY "ifsc","accountNoHashLegacy"
        HAVING COUNT(*) > 1
        LIMIT 1
      `);
      if (duplicate.rowCount) {
        throw new Error("Duplicate legacy vendor account fingerprints must be reviewed before migration.");
      }
      await client.query("COMMIT");
      if (vendors.rowCount) {
        console.log(`Encrypted legacy vendor-account fields for ${vendors.rowCount} vendor records.`);
      }
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : "Unknown migration preflight error";
  console.error(`Vendor account migration preflight failed: ${message}`);
  process.exitCode = 1;
});
