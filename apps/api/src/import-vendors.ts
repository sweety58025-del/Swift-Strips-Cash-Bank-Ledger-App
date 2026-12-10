import "dotenv/config";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import pg from "pg";
import {
  encryptVendorAccountNo,
  hashVendorAccountNo,
} from "./vendor-account-security";
import { readVendorWorkbook } from "./read-vendor-workbook";
import {
  IMPORT_HEADERS,
  normalizeVendorRows,
  type ImportedVendor,
  type VendorImportReport,
} from "./vendor-import-core";

type ExistingVendor = {
  id: string;
  tallyLedgerName: string | null;
  displayName: string;
  legalName: string | null;
  gstin: string | null;
  pan: string | null;
  rawGstin: string | null;
  rawPan: string | null;
  addressLine: string | null;
  city: string | null;
  state: string | null;
  pincode: string | null;
  country: string | null;
  placeOfSupply: string | null;
  source: string;
  status: string;
  reviewFlags: string[];
  notes: string | null;
  accounts: Array<{ label: string; bankName: string; accountNoHash: string; ifsc: string; isDefault: boolean; active: boolean }>;
  aliases: string[];
};

type ImportCounts = { new: number; updated: number; unchanged: number };
type Options = { file?: string; dryRun: boolean; exportPath?: string };

const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL ?? "postgresql://swift:swift@localhost:5432/swift_ledger",
});

function optionsFrom(argv: string[]): Options {
  const options: Options = { dryRun: false };
  for (let index = 0; index < argv.length; index += 1) {
    const option = argv[index];
    if (option === "--file") {
      options.file = argv[++index];
    } else if (option === "--dry-run") {
      options.dryRun = true;
    } else if (option === "--export") {
      options.exportPath = argv[index + 1] && !argv[index + 1].startsWith("--")
        ? argv[++index]
        : "data/vendor_master_export.csv";
    } else {
      throw new Error(`Unknown option: ${option}`);
    }
  }
  return options;
}

async function loadExisting(queryable: pg.Pool | pg.PoolClient): Promise<ExistingVendor[]> {
  const [vendors, accounts, aliases] = await Promise.all([
    queryable.query(`
      SELECT "id","tallyLedgerName","displayName","legalName","gstin","pan","rawGstin","rawPan",
        "addressLine","city","state","pincode","country","placeOfSupply","source","status","reviewFlags","notes"
      FROM "Vendor"
    `),
    queryable.query(`
      SELECT "vendorId","label","bankName","accountNoHash","ifsc","isDefault","active"
      FROM "VendorBankAccount"
    `),
    queryable.query(`SELECT "vendorId","alias" FROM "VendorAlias"`),
  ]);
  return vendors.rows.map((vendor) => ({
    ...vendor,
    reviewFlags: vendor.reviewFlags ?? [],
    accounts: accounts.rows.filter((account) => account.vendorId === vendor.id),
    aliases: aliases.rows.filter((alias) => alias.vendorId === vendor.id).map((alias) => alias.alias),
  }));
}

function matchExisting(imported: ImportedVendor, vendors: ExistingVendor[]) {
  if (imported.gstin) {
    const gstinMatch = vendors.find((vendor) => vendor.gstin === imported.gstin);
    if (gstinMatch) return gstinMatch;
  }
  return vendors.find((vendor) => vendor.tallyLedgerName === imported.tallyLedgerName
    || vendor.aliases.includes(imported.tallyLedgerName));
}

function sameStrings(left: string[], right: string[]) {
  return left.slice().sort().join("\0") === right.slice().sort().join("\0");
}

function isUnchanged(imported: ImportedVendor, existing: ExistingVendor) {
  const fields: Array<keyof ImportedVendor> = [
    "tallyLedgerName", "displayName", "legalName", "gstin", "pan", "rawGstin", "rawPan",
    "addressLine", "city", "state", "pincode", "country", "placeOfSupply", "status",
  ];
  if (fields.some((field) => imported[field] !== existing[field as keyof ExistingVendor])) return false;
  if (existing.source !== "TALLY_IMPORT" || !sameStrings(imported.reviewFlags, existing.reviewFlags)) return false;
  if (!sameStrings(imported.aliases, existing.aliases)) return false;
  const accountFingerprints = imported.bankAccounts.map((account, index) => ({
    label: account.label,
    bankName: account.bankName,
    accountNoHash: hashVendorAccountNo(account.accountNo),
    ifsc: account.ifsc,
    isDefault: index === 0,
    active: true,
  }));
  const currentAccounts = existing.accounts.map((account) => ({
    label: account.label,
    bankName: account.bankName,
    accountNoHash: account.accountNoHash,
    ifsc: account.ifsc,
    isDefault: account.isDefault,
    active: account.active,
  }));
  return JSON.stringify(accountFingerprints.sort(accountSort)) === JSON.stringify(currentAccounts.sort(accountSort));
}

function accountSort<T extends { ifsc: string; accountNoHash: string }>(a: T, b: T) {
  return `${a.ifsc}:${a.accountNoHash}`.localeCompare(`${b.ifsc}:${b.accountNoHash}`);
}

function classify(report: VendorImportReport, existing: ExistingVendor[]): ImportCounts {
  const counts: ImportCounts = { new: 0, updated: 0, unchanged: 0 };
  for (const imported of report.vendors) {
    const current = matchExisting(imported, existing);
    if (!current) counts.new += 1;
    else if (isUnchanged(imported, current)) counts.unchanged += 1;
    else counts.updated += 1;
  }
  return counts;
}

function displayReport(report: VendorImportReport, counts: ImportCounts) {
  console.log(JSON.stringify({
    inputRows: report.inputRows,
    vendors: report.vendors.length,
    merges: report.mergedRows,
    changes: counts,
    warnings: report.warnings,
    rejects: report.rejects,
  }, null, 2));
}

async function exportCsv(outputPath: string) {
  const [vendors, bankAccounts, aliases] = await Promise.all([
    pool.query(`SELECT "id","tallyLedgerName","gstin","pan","legalName","addressLine","state","pincode","country","placeOfSupply" FROM "Vendor" ORDER BY "displayName"`),
    pool.query(`SELECT "vendorId","bankName","ifsc" FROM "VendorBankAccount" WHERE "active"=true ORDER BY "isDefault" DESC,"createdAt"`),
    pool.query(`SELECT "vendorId","alias" FROM "VendorAlias" ORDER BY "alias"`),
  ]);
  const headers = [...IMPORT_HEADERS];
  const lines = [headers];
  for (const vendor of vendors.rows) {
    const ledgerNames = [
      vendor.tallyLedgerName,
      ...aliases.rows.filter((alias) => alias.vendorId === vendor.id).map((alias) => alias.alias),
    ].filter((value): value is string => Boolean(value));
    const accounts = bankAccounts.rows.filter((account) => account.vendorId === vendor.id);
    for (const ledgerName of ledgerNames) {
      const accountRows = accounts.length ? accounts : [{ bankName: "", ifsc: "" }];
      for (const account of accountRows) {
        lines.push([
          ledgerName,
          vendor.gstin ?? "",
          vendor.pan ?? "",
          vendor.legalName ?? "",
          vendor.addressLine ?? "",
          vendor.state ?? "",
          vendor.pincode ?? "",
          vendor.country ?? "",
          vendor.placeOfSupply ?? "",
          account.bankName,
          "",
          account.ifsc,
        ]);
      }
    }
  }
  const csv = lines.map((row) => row.map((field) => `"${String(field).replaceAll('"', '""')}"`).join(",")).join("\r\n");
  await writeFile(outputPath, `${csv}\r\n`, { encoding: "utf8", flag: "wx" });
  console.log(`Exported ${vendors.rowCount} vendor records without account numbers to ${outputPath}.`);
}

async function persistImport(report: VendorImportReport, counts: ImportCounts) {
  if (process.env.LEDGER_PROFILE === "demo") {
    throw new Error("Vendor import is disabled for the demo database profile.");
  }
  if (report.rejects.length) throw new Error("Import aborted because the workbook has rejected rows.");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const existing = await loadExisting(client);
    for (const vendor of existing) {
      if (vendor.notes === "DEMO_DATA") {
        throw new Error("Vendor import cannot run against a database containing demo seed data.");
      }
    }
    for (const imported of report.vendors) {
      const match = matchExisting(imported, existing);
      if (match && isUnchanged(imported, match)) continue;
      const id = match?.id ?? `vendor-${randomUUID()}`;
      const now = new Date();
      const fields = [
        imported.tallyLedgerName, imported.displayName, imported.legalName, imported.gstin,
        imported.pan, imported.rawGstin, imported.rawPan, imported.addressLine, imported.city,
        imported.state, imported.pincode, imported.country, imported.placeOfSupply,
        imported.status, imported.reviewFlags,
      ];
      if (match) {
        await client.query(`
          UPDATE "Vendor" SET
            "tallyLedgerName"=$1,"displayName"=$2,"legalName"=$3,"gstin"=$4,"pan"=$5,
            "rawGstin"=$6,"rawPan"=$7,"addressLine"=$8,"city"=$9,"state"=$10,
            "pincode"=$11,"country"=$12,"placeOfSupply"=$13,"source"='TALLY_IMPORT',
            "status"=$14,"reviewFlags"=$15,"importedAt"=$16,"updatedAt"=$16
          WHERE "id"=$17
        `, [...fields, now, id]);
      } else {
        await client.query(`
          INSERT INTO "Vendor" (
            "id","tallyLedgerName","displayName","legalName","gstin","pan","rawGstin","rawPan",
            "addressLine","city","state","pincode","country","placeOfSupply","source","status",
            "reviewFlags","importedAt","createdAt","updatedAt"
          ) VALUES (
            $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,'TALLY_IMPORT',$15,$16,$17,$17,$17
          )
        `, [id, ...fields, now]);
      }

      await client.query(`UPDATE "VendorBankAccount" SET "isDefault"=false WHERE "vendorId"=$1`, [id]);
      for (const [index, account] of imported.bankAccounts.entries()) {
        const accountNoHash = hashVendorAccountNo(account.accountNo);
        const sameAccount = await client.query(`
          SELECT "id","vendorId" FROM "VendorBankAccount"
          WHERE "ifsc"=$1 AND "accountNoHash"=$2
        `, [account.ifsc, accountNoHash]);
        if (sameAccount.rowCount && sameAccount.rows[0].vendorId !== id) {
          throw new Error("A bank account is already assigned to a different vendor.");
        }
        const currentAccount = sameAccount.rows[0];
        if (currentAccount) {
          await client.query(`
            UPDATE "VendorBankAccount" SET "label"=$1,"bankName"=$2,"isDefault"=$3,
              "active"=true,"updatedAt"=$4 WHERE "id"=$5
          `, [account.label, account.bankName, index === 0, now, currentAccount.id]);
        } else {
          await client.query(`
            INSERT INTO "VendorBankAccount" (
              "id","vendorId","label","bankName","accountNoEncrypted","accountNoHash",
              "accountNoLast4","ifsc","isDefault","active","createdAt","updatedAt"
            ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,true,$10,$10)
          `, [
            `vba-${randomUUID()}`, id, account.label, account.bankName,
            encryptVendorAccountNo(account.accountNo), accountNoHash,
            account.accountNoLast4, account.ifsc, index === 0, now,
          ]);
        }
      }

      for (const alias of imported.aliases) {
        const owner = await client.query(`SELECT "vendorId" FROM "VendorAlias" WHERE "alias"=$1`, [alias]);
        if (owner.rowCount && owner.rows[0].vendorId !== id) {
          throw new Error("A Tally ledger alias is already assigned to a different vendor.");
        }
        if (!owner.rowCount) {
          await client.query(
            `INSERT INTO "VendorAlias" ("id","vendorId","alias","kind") VALUES ($1,$2,$3,'TALLY_LEDGER')`,
            [`alias-${randomUUID()}`, id, alias],
          );
        }
      }

      await client.query(`
        INSERT INTO "AuditLog" ("id","action","entity","entityId","afterJson","timestamp")
        VALUES ($1,'IMPORT_VENDOR','Vendor',$2,$3,CURRENT_TIMESTAMP)
      `, [
        `audit-${randomUUID()}`,
        id,
        JSON.stringify({ source: "TALLY_IMPORT", displayName: imported.displayName, bankAccountCount: imported.bankAccounts.length }),
      ]);
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
  displayReport(report, counts);
}

async function main() {
  const options = optionsFrom(process.argv.slice(2));
  if (options.exportPath) {
    await exportCsv(path.resolve(options.exportPath));
    return;
  }
  if (!options.file) throw new Error("Use --file <path> or --export [path].");
  const rows = await readVendorWorkbook(path.resolve(options.file));
  const report = normalizeVendorRows(rows);
  const existing = await loadExisting(pool);
  const counts = classify(report, existing);
  displayReport(report, counts);
  if (!options.dryRun) await persistImport(report, counts);
}

main()
  .catch((error: unknown) => {
    const message = error instanceof Error ? error.message : "Unknown vendor import error";
    console.error(`Vendor import failed: ${message}`);
    process.exitCode = 1;
  })
  .finally(async () => pool.end());
