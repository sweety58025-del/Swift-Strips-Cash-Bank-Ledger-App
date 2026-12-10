CREATE TYPE "BankTransferStatus" AS ENUM ('DRAFT', 'POSTED', 'REVERSED');
CREATE TYPE "CashReceiptStatus" AS ENUM ('DRAFT', 'POSTED', 'PARTLY_DISTRIBUTED', 'FULLY_DISTRIBUTED', 'REVERSED');
CREATE TYPE "DistributionStatus" AS ENUM ('PENDING_ACKNOWLEDGEMENT', 'ACKNOWLEDGED');
CREATE TYPE "ApprovalState" AS ENUM ('REQUESTED', 'APPROVED', 'REJECTED');
CREATE TYPE "ExchangeStatus" AS ENUM ('OPEN', 'MATCHED', 'DISPUTED');
CREATE TYPE "DayCloseState" AS ENUM ('OPEN', 'COUNTED', 'APPROVED');
CREATE TYPE "AdjustmentStatus" AS ENUM ('REQUESTED', 'APPROVED', 'REJECTED');

ALTER TABLE "BankTransfer"
  ADD COLUMN IF NOT EXISTS "isReversal" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "reversesId" TEXT,
  ALTER COLUMN "state" DROP DEFAULT,
  ALTER COLUMN "state" TYPE "BankTransferStatus"
    USING (CASE "state"::text WHEN 'DRAFT' THEN 'DRAFT' WHEN 'REVERSED' THEN 'REVERSED' ELSE 'POSTED' END)::"BankTransferStatus",
  ALTER COLUMN "state" SET DEFAULT 'POSTED';

ALTER TABLE "CashReceipt"
  ADD COLUMN IF NOT EXISTS "isReversal" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "reversesId" TEXT,
  ALTER COLUMN "state" DROP DEFAULT,
  ALTER COLUMN "state" TYPE "CashReceiptStatus"
    USING (CASE "state"::text
      WHEN 'DRAFT' THEN 'DRAFT'
      WHEN 'FULLY_DISTRIBUTED' THEN 'FULLY_DISTRIBUTED'
      WHEN 'PARTLY_DISTRIBUTED' THEN 'PARTLY_DISTRIBUTED'
      WHEN 'REVERSED' THEN 'REVERSED'
      ELSE 'POSTED'
    END)::"CashReceiptStatus",
  ALTER COLUMN "state" SET DEFAULT 'PARTLY_DISTRIBUTED';

ALTER TABLE "CashDistribution"
  ALTER COLUMN "state" DROP DEFAULT,
  ALTER COLUMN "state" TYPE "DistributionStatus"
    USING (CASE WHEN "state"::text IN ('APPROVED', 'ACKNOWLEDGED') THEN 'ACKNOWLEDGED' ELSE 'PENDING_ACKNOWLEDGEMENT' END)::"DistributionStatus",
  ALTER COLUMN "state" SET DEFAULT 'PENDING_ACKNOWLEDGEMENT';

ALTER TABLE "Reversal"
  ALTER COLUMN "state" DROP DEFAULT,
  ALTER COLUMN "state" TYPE "ApprovalState"
    USING ("state"::text)::"ApprovalState",
  ALTER COLUMN "state" SET DEFAULT 'REQUESTED';

ALTER TABLE "BankTransfer"
  ADD CONSTRAINT "BankTransfer_reversesId_fkey"
  FOREIGN KEY ("reversesId") REFERENCES "BankTransfer"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "CashReceipt"
  ADD CONSTRAINT "CashReceipt_reversesId_fkey"
  FOREIGN KEY ("reversesId") REFERENCES "CashReceipt"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE IF NOT EXISTS "Adjustment" (
  "id" TEXT NOT NULL,
  "targetType" TEXT NOT NULL,
  "targetId" TEXT NOT NULL,
  "amountPaise" BIGINT NOT NULL,
  "reason" TEXT NOT NULL,
  "supportingNote" TEXT NOT NULL,
  "requesterId" TEXT NOT NULL,
  "approverId" TEXT,
  "status" "AdjustmentStatus" NOT NULL DEFAULT 'REQUESTED',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "Adjustment_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "Exchange" (
  "id" TEXT NOT NULL,
  "vendorId" TEXT NOT NULL,
  "status" "ExchangeStatus" NOT NULL DEFAULT 'OPEN',
  "purpose" TEXT NOT NULL,
  "transferIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
  "receiptIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
  "notes" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "Exchange_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "DayClose" (
  "id" TEXT NOT NULL,
  "date" TIMESTAMP(3) NOT NULL,
  "status" "DayCloseState" NOT NULL DEFAULT 'OPEN',
  "countedPaise" BIGINT,
  "systemPaise" BIGINT,
  "differencePaise" BIGINT,
  "countedById" TEXT,
  "approvedById" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "DayClose_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "DayClose_date_key" ON "DayClose"("date");

DROP TYPE IF EXISTS "EntryState";

CREATE OR REPLACE FUNCTION prevent_audit_mutation()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'AuditLog is append-only';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS audit_append_only_update ON "AuditLog";
CREATE TRIGGER audit_append_only_update
BEFORE UPDATE ON "AuditLog"
FOR EACH ROW EXECUTE FUNCTION prevent_audit_mutation();

DROP TRIGGER IF EXISTS audit_append_only_delete ON "AuditLog";
CREATE TRIGGER audit_append_only_delete
BEFORE DELETE ON "AuditLog"
FOR EACH ROW EXECUTE FUNCTION prevent_audit_mutation();
