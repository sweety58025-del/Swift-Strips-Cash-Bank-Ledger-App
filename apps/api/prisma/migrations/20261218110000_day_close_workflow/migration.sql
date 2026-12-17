ALTER TABLE "DayClose"
  ADD COLUMN "countReason" TEXT,
  ADD COLUMN "countIdempotencyKey" TEXT,
  ADD COLUMN "countedAt" TIMESTAMP(3),
  ADD COLUMN "approvedAt" TIMESTAMP(3);

CREATE UNIQUE INDEX "DayClose_countIdempotencyKey_key" ON "DayClose"("countIdempotencyKey");
