CREATE TYPE "VendorSource" AS ENUM ('TALLY_IMPORT', 'MANUAL');
CREATE TYPE "VendorAliasKind" AS ENUM ('TALLY_LEDGER');
ALTER TYPE "VendorStatus" ADD VALUE IF NOT EXISTS 'NEEDS_REVIEW';

ALTER TABLE "Vendor" ADD COLUMN IF NOT EXISTS "accountNoHashLegacy" TEXT;

ALTER TABLE "Vendor"
  ADD COLUMN "tallyLedgerName" TEXT,
  ADD COLUMN "displayName" TEXT,
  ADD COLUMN "legalName" TEXT,
  ADD COLUMN "gstin" TEXT,
  ADD COLUMN "pan" TEXT,
  ADD COLUMN "rawGstin" TEXT,
  ADD COLUMN "rawPan" TEXT,
  ADD COLUMN "addressLine" TEXT,
  ADD COLUMN "city" TEXT,
  ADD COLUMN "state" TEXT,
  ADD COLUMN "pincode" TEXT,
  ADD COLUMN "country" TEXT,
  ADD COLUMN "placeOfSupply" TEXT,
  ADD COLUMN "source" "VendorSource" NOT NULL DEFAULT 'MANUAL',
  ADD COLUMN "importedAt" TIMESTAMP(3),
  ADD COLUMN "reviewFlags" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

WITH named AS (
  SELECT "id","name",COUNT(*) OVER (PARTITION BY "name") AS name_count
  FROM "Vendor"
)
UPDATE "Vendor" AS vendor
SET "displayName"=named."name",
    "tallyLedgerName"=CASE WHEN named.name_count=1 THEN named."name" ELSE NULL END
FROM named
WHERE vendor."id"=named."id";

ALTER TABLE "Vendor" ALTER COLUMN "displayName" SET NOT NULL;
ALTER TABLE "Vendor" ALTER COLUMN "phone" DROP NOT NULL;

CREATE TABLE "VendorBankAccount" (
  "id" TEXT NOT NULL,
  "vendorId" TEXT NOT NULL,
  "label" TEXT NOT NULL,
  "bankName" TEXT NOT NULL,
  "accountNoEncrypted" TEXT NOT NULL,
  "accountNoHash" TEXT NOT NULL,
  "accountNoLast4" TEXT NOT NULL,
  "ifsc" TEXT NOT NULL,
  "isDefault" BOOLEAN NOT NULL DEFAULT false,
  "active" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "VendorBankAccount_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "VendorBankAccount_vendorId_fkey"
    FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "Vendor") THEN
    IF NOT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE "table_schema"='public' AND "table_name"='Vendor' AND "column_name"='accountNoHashLegacy'
    ) THEN
      RAISE EXCEPTION 'Existing vendor accounts must be encrypted with npm run db:migrate before deploying this migration';
    END IF;
    IF EXISTS (SELECT 1 FROM "Vendor" WHERE "accountNoHashLegacy" IS NULL) THEN
      RAISE EXCEPTION 'Legacy vendor account fingerprints are incomplete; run npm run db:migrate';
    END IF;
    IF EXISTS (
      SELECT "ifsc","accountNoHashLegacy"
      FROM "Vendor"
      GROUP BY "ifsc","accountNoHashLegacy"
      HAVING COUNT(*) > 1
    ) THEN
      RAISE EXCEPTION 'Duplicate existing vendor bank-account fingerprints must be reviewed before migration';
    END IF;
  END IF;
END $$;

INSERT INTO "VendorBankAccount" (
  "id","vendorId","label","bankName","accountNoEncrypted","accountNoHash",
  "accountNoLast4","ifsc","isDefault","active","createdAt","updatedAt"
)
SELECT
  'vba-' || md5(vendor."id"),
  vendor."id",
  COALESCE(NULLIF(BTRIM(vendor."bankName"),''),'Legacy') || ' main',
  COALESCE(NULLIF(BTRIM(vendor."bankName"),''),'Legacy'),
  vendor."accountNoEncrypted",
  vendor."accountNoHashLegacy",
  vendor."accountNoLast4",
  vendor."ifsc",
  true,
  true,
  vendor."createdAt",
  CURRENT_TIMESTAMP
FROM "Vendor" AS vendor
WHERE vendor."accountNoEncrypted" IS NOT NULL;

CREATE UNIQUE INDEX "Vendor_tallyLedgerName_key" ON "Vendor"("tallyLedgerName");
CREATE UNIQUE INDEX "Vendor_gstin_key" ON "Vendor"("gstin");
CREATE UNIQUE INDEX "VendorBankAccount_vendorId_label_key" ON "VendorBankAccount"("vendorId","label");
CREATE UNIQUE INDEX "VendorBankAccount_ifsc_accountNoHash_key" ON "VendorBankAccount"("ifsc","accountNoHash");
CREATE INDEX "VendorBankAccount_vendorId_active_idx" ON "VendorBankAccount"("vendorId","active");

CREATE TABLE "VendorAlias" (
  "id" TEXT NOT NULL,
  "vendorId" TEXT NOT NULL,
  "alias" TEXT NOT NULL,
  "kind" "VendorAliasKind" NOT NULL,
  CONSTRAINT "VendorAlias_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "VendorAlias_vendorId_fkey"
    FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "VendorAlias_alias_key" ON "VendorAlias"("alias");

ALTER TABLE "BankTransfer" ADD COLUMN "vendorBankAccountId" TEXT;
UPDATE "BankTransfer" AS transfer
SET "vendorBankAccountId"=account."id"
FROM "VendorBankAccount" AS account
WHERE account."vendorId"=transfer."vendorId" AND account."isDefault"=true;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "BankTransfer" WHERE "vendorBankAccountId" IS NULL) THEN
    RAISE EXCEPTION 'Could not associate existing transfers with a vendor bank account';
  END IF;
END $$;
ALTER TABLE "BankTransfer" ALTER COLUMN "vendorBankAccountId" SET NOT NULL;
ALTER TABLE "BankTransfer"
  ADD CONSTRAINT "BankTransfer_vendorBankAccountId_fkey"
  FOREIGN KEY ("vendorBankAccountId") REFERENCES "VendorBankAccount"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX "BankTransfer_vendorBankAccountId_date_idx" ON "BankTransfer"("vendorBankAccountId","date");

ALTER TABLE "Vendor"
  DROP COLUMN "name",
  DROP COLUMN "bankHolder",
  DROP COLUMN "bankName",
  DROP COLUMN "accountNoEncrypted",
  DROP COLUMN "accountNoLast4",
  DROP COLUMN "ifsc",
  DROP COLUMN "gstinPan",
  DROP COLUMN "accountNoHashLegacy";
