CREATE TYPE "VendorLedgerEntryKind" AS ENUM ('CASH_PAYMENT', 'VENDOR_BILL');
CREATE TYPE "VendorLedgerEntryState" AS ENUM ('POSTED', 'REVERSED');

CREATE TABLE "VendorLedgerEntry" (
  "id" TEXT NOT NULL,
  "vendorId" TEXT NOT NULL,
  "custodyId" TEXT,
  "userId" TEXT NOT NULL,
  "kind" "VendorLedgerEntryKind" NOT NULL,
  "state" "VendorLedgerEntryState" NOT NULL DEFAULT 'POSTED',
  "amountPaise" BIGINT NOT NULL,
  "date" TIMESTAMP(3) NOT NULL,
  "reference" TEXT,
  "note" TEXT,
  "reversesId" TEXT,
  "idempotencyKey" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "VendorLedgerEntry_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "VendorLedgerEntry_positive_amount" CHECK ("amountPaise" > 0),
  CONSTRAINT "VendorLedgerEntry_cash_requires_custody" CHECK ("kind" <> 'CASH_PAYMENT' OR "custodyId" IS NOT NULL),
  CONSTRAINT "VendorLedgerEntry_bill_has_no_custody" CHECK ("kind" <> 'VENDOR_BILL' OR "custodyId" IS NULL)
);

CREATE UNIQUE INDEX "VendorLedgerEntry_idempotencyKey_key" ON "VendorLedgerEntry"("idempotencyKey");
CREATE INDEX "VendorLedgerEntry_vendorId_date_idx" ON "VendorLedgerEntry"("vendorId","date");
CREATE INDEX "VendorLedgerEntry_custodyId_date_idx" ON "VendorLedgerEntry"("custodyId","date");
CREATE INDEX "VendorLedgerEntry_reversesId_idx" ON "VendorLedgerEntry"("reversesId");

ALTER TABLE "VendorLedgerEntry" ADD CONSTRAINT "VendorLedgerEntry_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "VendorLedgerEntry" ADD CONSTRAINT "VendorLedgerEntry_custodyId_fkey" FOREIGN KEY ("custodyId") REFERENCES "CustodyAccount"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "VendorLedgerEntry" ADD CONSTRAINT "VendorLedgerEntry_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
