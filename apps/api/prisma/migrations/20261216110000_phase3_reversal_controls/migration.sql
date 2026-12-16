ALTER TABLE "Reversal"
  ADD COLUMN "idempotencyKey" TEXT,
  ADD COLUMN "reviewedById" TEXT,
  ADD COLUMN "reviewedAt" TIMESTAMP(3),
  ADD COLUMN "resolutionNote" TEXT;

CREATE UNIQUE INDEX "Reversal_idempotencyKey_key" ON "Reversal"("idempotencyKey");
CREATE INDEX "Reversal_state_createdAt_idx" ON "Reversal"("state","createdAt");

ALTER TABLE "VendorLedgerEntry"
  ADD COLUMN "isReversal" BOOLEAN NOT NULL DEFAULT false;

CREATE UNIQUE INDEX "VendorLedgerEntry_one_reversal_per_original_key"
  ON "VendorLedgerEntry"("reversesId")
  WHERE "isReversal" = true;

CREATE TABLE "CashDistributionReversal" (
  "id" TEXT NOT NULL,
  "distributionId" TEXT NOT NULL,
  "reversalId" TEXT NOT NULL,
  "amountPaise" BIGINT NOT NULL,
  "date" DATE NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CashDistributionReversal_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "CashDistributionReversal_positive_amount" CHECK ("amountPaise" > 0),
  CONSTRAINT "CashDistributionReversal_distributionId_key" UNIQUE ("distributionId"),
  CONSTRAINT "CashDistributionReversal_reversalId_key" UNIQUE ("reversalId"),
  CONSTRAINT "CashDistributionReversal_distributionId_fkey"
    FOREIGN KEY ("distributionId") REFERENCES "CashDistribution"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "CashDistributionReversal_reversalId_fkey"
    FOREIGN KEY ("reversalId") REFERENCES "Reversal"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE INDEX "CashDistributionReversal_date_idx" ON "CashDistributionReversal"("date");

CREATE UNIQUE INDEX "BankTransfer_normalized_utr_non_reversal_key"
  ON "BankTransfer" (upper(regexp_replace(btrim("utr"), '[[:space:]]+', '', 'g')))
  WHERE "isReversal" = false;
