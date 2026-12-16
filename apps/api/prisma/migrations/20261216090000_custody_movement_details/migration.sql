ALTER TABLE "CustodyEntry"
ADD COLUMN "counterparty" TEXT,
ADD COLUMN "purpose" TEXT,
ADD COLUMN "note" TEXT;

CREATE INDEX "CustodyEntry_linkedRecord_idx" ON "CustodyEntry"("linkedRecord");
