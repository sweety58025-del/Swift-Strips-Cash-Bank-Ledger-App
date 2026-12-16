ALTER TABLE "CashLedgerAccount" ALTER COLUMN "updatedAt" DROP DEFAULT;
ALTER TABLE "Party" ALTER COLUMN "updatedAt" DROP DEFAULT;

ALTER TABLE "CashLedgerBackfillCheck"
  RENAME CONSTRAINT "CashLedgerBackfillCheck_accountId_fkey"
  TO "CashLedgerBackfillCheck_cashLedgerAccountId_fkey";
ALTER INDEX "CashLedgerBackfillCheck_accountId_createdAt_idx"
  RENAME TO "CashLedgerBackfillCheck_cashLedgerAccountId_createdAt_idx";
