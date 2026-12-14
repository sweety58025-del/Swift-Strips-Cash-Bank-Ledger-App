CREATE TYPE "OpeningDirection" AS ENUM ('TO_TAKE', 'TO_PAY');
CREATE TYPE "OpeningBalanceState" AS ENUM ('ACTIVE', 'REVERSED', 'PENDING_APPROVAL');

CREATE TABLE "OpeningBalance" (
  "id" TEXT NOT NULL,
  "vendorId" TEXT,
  "custodyId" TEXT,
  "direction" "OpeningDirection" NOT NULL,
  "amountPaise" BIGINT NOT NULL,
  "asOfDate" TIMESTAMP(3) NOT NULL,
  "note" TEXT,
  "state" "OpeningBalanceState" NOT NULL DEFAULT 'ACTIVE',
  "reversesId" TEXT,
  "createdById" TEXT NOT NULL,
  "approvedById" TEXT,
  "idempotencyKey" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "OpeningBalance_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "OpeningBalance_exactly_one_target" CHECK (
    ("vendorId" IS NOT NULL AND "custodyId" IS NULL)
    OR ("vendorId" IS NULL AND "custodyId" IS NOT NULL)
  ),
  CONSTRAINT "OpeningBalance_positive_amount" CHECK ("amountPaise" >= 0)
);

CREATE UNIQUE INDEX "OpeningBalance_idempotencyKey_key" ON "OpeningBalance"("idempotencyKey");
CREATE UNIQUE INDEX "OpeningBalance_one_active_vendor" ON "OpeningBalance"("vendorId") WHERE "vendorId" IS NOT NULL AND "state"='ACTIVE';
CREATE UNIQUE INDEX "OpeningBalance_one_active_custody" ON "OpeningBalance"("custodyId") WHERE "custodyId" IS NOT NULL AND "state"='ACTIVE';
CREATE INDEX "OpeningBalance_vendorId_state_idx" ON "OpeningBalance"("vendorId","state");
CREATE INDEX "OpeningBalance_custodyId_state_idx" ON "OpeningBalance"("custodyId","state");

ALTER TABLE "OpeningBalance" ADD CONSTRAINT "OpeningBalance_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "OpeningBalance" ADD CONSTRAINT "OpeningBalance_custodyId_fkey" FOREIGN KEY ("custodyId") REFERENCES "CustodyAccount"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "OpeningBalance" ADD CONSTRAINT "OpeningBalance_reversesId_fkey" FOREIGN KEY ("reversesId") REFERENCES "OpeningBalance"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "OpeningBalance" ADD CONSTRAINT "OpeningBalance_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
