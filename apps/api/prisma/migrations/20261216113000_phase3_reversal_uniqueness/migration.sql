CREATE UNIQUE INDEX "Reversal_one_live_decision_per_source_key"
  ON "Reversal" ("entityType", "entityId")
  WHERE "state" IN ('REQUESTED', 'APPROVED');

CREATE UNIQUE INDEX "BankTransfer_one_reversal_per_original_key"
  ON "BankTransfer" ("reversesId")
  WHERE "isReversal" = true;

CREATE UNIQUE INDEX "CashReceipt_one_reversal_per_original_key"
  ON "CashReceipt" ("reversesId")
  WHERE "isReversal" = true;
