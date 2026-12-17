CREATE TABLE "ProofAttachment" (
  "id" TEXT NOT NULL,
  "entityType" TEXT NOT NULL CHECK ("entityType" IN ('BANK_TRANSFER','CASH_RECEIPT','VENDOR_LEDGER_ENTRY','BANK_ENTRY','CASH_MOVEMENT')),
  "entityId" TEXT NOT NULL,
  "storageKey" TEXT NOT NULL,
  "originalName" TEXT NOT NULL,
  "mimeType" TEXT NOT NULL CHECK ("mimeType" IN ('application/pdf','image/png','image/jpeg')),
  "sizeBytes" INTEGER NOT NULL CHECK ("sizeBytes" > 0 AND "sizeBytes" <= 10485760),
  "sha256" TEXT NOT NULL CHECK ("sha256" ~ '^[0-9a-f]{64}$'),
  "idempotencyKey" TEXT NOT NULL,
  "uploadedById" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ProofAttachment_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ProofAttachment_uploadedById_fkey" FOREIGN KEY ("uploadedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "ProofAttachment_storageKey_key" ON "ProofAttachment"("storageKey");
CREATE UNIQUE INDEX "ProofAttachment_idempotencyKey_key" ON "ProofAttachment"("idempotencyKey");
CREATE INDEX "ProofAttachment_entityType_entityId_createdAt_idx" ON "ProofAttachment"("entityType","entityId","createdAt");

CREATE FUNCTION reject_proof_attachment_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'proof attachments are append-only';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "ProofAttachment_append_only"
  BEFORE UPDATE OR DELETE ON "ProofAttachment"
  FOR EACH ROW EXECUTE FUNCTION reject_proof_attachment_mutation();
