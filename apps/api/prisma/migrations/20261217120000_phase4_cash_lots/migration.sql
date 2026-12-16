CREATE TABLE "CashLedgerAccount" (
  "id" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "legacyCustodyId" TEXT,
  "active" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CashLedgerAccount_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "CashLedgerAccount_kind_check" CHECK ("kind" IN ('POOL','CUSTODY')),
  CONSTRAINT "CashLedgerAccount_legacyCustodyId_fkey"
    FOREIGN KEY ("legacyCustodyId") REFERENCES "CustodyAccount"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "CashLedgerAccount_legacyCustodyId_key" ON "CashLedgerAccount"("legacyCustodyId");
CREATE UNIQUE INDEX "CashLedgerAccount_one_pool_key" ON "CashLedgerAccount"("kind") WHERE "kind"='POOL';
CREATE INDEX "CashLedgerAccount_kind_active_idx" ON "CashLedgerAccount"("kind","active");

CREATE TABLE "Party" (
  "id" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "active" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "Party_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "Party_kind_check" CHECK ("kind" IN ('PERSON','PLACE','EXPENSE_HEAD','VENDOR','OTHER'))
);
CREATE UNIQUE INDEX "Party_active_name_kind_key"
  ON "Party"("kind",lower(btrim("name"))) WHERE "active"=true;
CREATE INDEX "Party_kind_active_name_idx" ON "Party"("kind","active","name");

CREATE TABLE "CashLot" (
  "id" TEXT NOT NULL,
  "sourceType" TEXT NOT NULL,
  "sourceId" TEXT NOT NULL,
  "sourceDate" DATE NOT NULL,
  "originalAmountPaise" BIGINT NOT NULL,
  "attributionState" TEXT NOT NULL DEFAULT 'ATTRIBUTED',
  "vendorId" TEXT,
  "createdById" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CashLot_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "CashLot_positive_amount" CHECK ("originalAmountPaise">0),
  CONSTRAINT "CashLot_source_type_check" CHECK ("sourceType" IN ('RECEIPT','OPENING','UNATTRIBUTED','DAY_CLOSE_SURPLUS')),
  CONSTRAINT "CashLot_attribution_state_check" CHECK ("attributionState" IN ('ATTRIBUTED','UNATTRIBUTED')),
  CONSTRAINT "CashLot_sourceType_sourceId_key" UNIQUE ("sourceType","sourceId"),
  CONSTRAINT "CashLot_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "CashLot_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "CashLot_sourceDate_createdAt_id_idx" ON "CashLot"("sourceDate","createdAt","id");
CREATE INDEX "CashLot_vendorId_sourceDate_idx" ON "CashLot"("vendorId","sourceDate");

CREATE TABLE "CashMovement" (
  "id" TEXT NOT NULL,
  "type" TEXT NOT NULL,
  "effectiveDate" DATE NOT NULL,
  "fromAccountId" TEXT,
  "toAccountId" TEXT,
  "partyId" TEXT,
  "vendorId" TEXT,
  "sourceType" TEXT,
  "sourceId" TEXT,
  "amountPaise" BIGINT NOT NULL,
  "vendorDeltaPaise" BIGINT NOT NULL DEFAULT 0,
  "purpose" TEXT,
  "counterpartySnapshot" TEXT,
  "proofUrl" TEXT,
  "userId" TEXT,
  "idempotencyKey" TEXT NOT NULL,
  "reversesId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CashMovement_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "CashMovement_positive_amount" CHECK ("amountPaise">0),
  CONSTRAINT "CashMovement_type_check" CHECK ("type" IN ('OPENING','RECEIPT','ALLOCATE','TRANSFER','PAYMENT','RETURN','REVERSAL','DAY_CLOSE_ADJUSTMENT')),
  CONSTRAINT "CashMovement_idempotencyKey_key" UNIQUE ("idempotencyKey"),
  CONSTRAINT "CashMovement_fromAccountId_fkey" FOREIGN KEY ("fromAccountId") REFERENCES "CashLedgerAccount"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "CashMovement_toAccountId_fkey" FOREIGN KEY ("toAccountId") REFERENCES "CashLedgerAccount"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "CashMovement_partyId_fkey" FOREIGN KEY ("partyId") REFERENCES "Party"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "CashMovement_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "CashMovement_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "CashMovement_reversesId_fkey" FOREIGN KEY ("reversesId") REFERENCES "CashMovement"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "CashMovement_effectiveDate_createdAt_id_idx" ON "CashMovement"("effectiveDate","createdAt","id");
CREATE INDEX "CashMovement_vendorId_effectiveDate_idx" ON "CashMovement"("vendorId","effectiveDate");
CREATE INDEX "CashMovement_fromAccountId_effectiveDate_idx" ON "CashMovement"("fromAccountId","effectiveDate");
CREATE INDEX "CashMovement_toAccountId_effectiveDate_idx" ON "CashMovement"("toAccountId","effectiveDate");

CREATE TABLE "MovementLot" (
  "movementId" TEXT NOT NULL,
  "lotId" TEXT NOT NULL,
  "accountId" TEXT NOT NULL,
  "side" TEXT NOT NULL,
  "amountPaise" BIGINT NOT NULL,
  CONSTRAINT "MovementLot_pkey" PRIMARY KEY ("movementId","lotId","accountId","side"),
  CONSTRAINT "MovementLot_positive_amount" CHECK ("amountPaise">0),
  CONSTRAINT "MovementLot_side_check" CHECK ("side" IN ('IN','OUT')),
  CONSTRAINT "MovementLot_movementId_fkey" FOREIGN KEY ("movementId") REFERENCES "CashMovement"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "MovementLot_lotId_fkey" FOREIGN KEY ("lotId") REFERENCES "CashLot"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "MovementLot_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "CashLedgerAccount"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "MovementLot_lotId_accountId_idx" ON "MovementLot"("lotId","accountId");
CREATE INDEX "MovementLot_accountId_movementId_idx" ON "MovementLot"("accountId","movementId");

CREATE TABLE "CashMovementEvent" (
  "id" TEXT NOT NULL,
  "movementId" TEXT NOT NULL,
  "state" TEXT NOT NULL,
  "actorId" TEXT,
  "reason" TEXT,
  "idempotencyKey" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CashMovementEvent_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "CashMovementEvent_state_check" CHECK ("state" IN ('IN_TRANSIT','ACKNOWLEDGED','REJECTED','REVERSAL_APPROVED')),
  CONSTRAINT "CashMovementEvent_idempotencyKey_key" UNIQUE ("idempotencyKey"),
  CONSTRAINT "CashMovementEvent_movementId_fkey" FOREIGN KEY ("movementId") REFERENCES "CashMovement"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "CashMovementEvent_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "CashMovementEvent_one_terminal_state_key" ON "CashMovementEvent"("movementId")
  WHERE "state" IN ('ACKNOWLEDGED','REJECTED','REVERSAL_APPROVED');
CREATE INDEX "CashMovementEvent_movementId_createdAt_id_idx" ON "CashMovementEvent"("movementId","createdAt","id");

CREATE TABLE "BankEntry" (
  "id" TEXT NOT NULL,
  "bankAccountId" TEXT,
  "vendorId" TEXT,
  "direction" TEXT NOT NULL,
  "date" DATE NOT NULL,
  "amountPaise" BIGINT NOT NULL,
  "utr" TEXT NOT NULL,
  "purpose" TEXT,
  "proofUrl" TEXT,
  "state" TEXT NOT NULL DEFAULT 'POSTED',
  "createdById" TEXT,
  "idempotencyKey" TEXT NOT NULL,
  "legacyBankTransferId" TEXT,
  "reversesId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "BankEntry_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "BankEntry_positive_amount" CHECK ("amountPaise">0),
  CONSTRAINT "BankEntry_direction_check" CHECK ("direction" IN ('OUT','IN')),
  CONSTRAINT "BankEntry_idempotencyKey_key" UNIQUE ("idempotencyKey"),
  CONSTRAINT "BankEntry_legacyBankTransferId_key" UNIQUE ("legacyBankTransferId"),
  CONSTRAINT "BankEntry_bankAccountId_fkey" FOREIGN KEY ("bankAccountId") REFERENCES "BankAccount"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "BankEntry_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "BankEntry_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "BankEntry_reversesId_fkey" FOREIGN KEY ("reversesId") REFERENCES "BankEntry"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "BankEntry_global_normalized_utr_key"
  ON "BankEntry"(upper(regexp_replace(btrim("utr"), '[[:space:]]+', '', 'g')))
  WHERE "reversesId" IS NULL;
CREATE INDEX "BankEntry_bankAccountId_date_createdAt_idx" ON "BankEntry"("bankAccountId","date","createdAt");
CREATE INDEX "BankEntry_vendorId_date_idx" ON "BankEntry"("vendorId","date");

CREATE TABLE "ExchangeMatch" (
  "id" TEXT NOT NULL,
  "bankEntryId" TEXT NOT NULL,
  "cashReceiptId" TEXT,
  "cashMovementId" TEXT,
  "amountPaise" BIGINT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ExchangeMatch_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ExchangeMatch_positive_amount" CHECK ("amountPaise">0),
  CONSTRAINT "ExchangeMatch_one_cash_side_check" CHECK (("cashReceiptId" IS NULL) <> ("cashMovementId" IS NULL)),
  CONSTRAINT "ExchangeMatch_idempotencyKey_key" UNIQUE ("idempotencyKey"),
  CONSTRAINT "ExchangeMatch_bankEntryId_fkey" FOREIGN KEY ("bankEntryId") REFERENCES "BankEntry"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "ExchangeMatch_cashReceiptId_fkey" FOREIGN KEY ("cashReceiptId") REFERENCES "CashReceipt"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "ExchangeMatch_cashMovementId_fkey" FOREIGN KEY ("cashMovementId") REFERENCES "CashMovement"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "ExchangeMatch_bankEntryId_createdAt_idx" ON "ExchangeMatch"("bankEntryId","createdAt");
CREATE INDEX "ExchangeMatch_cashReceiptId_idx" ON "ExchangeMatch"("cashReceiptId");
CREATE INDEX "ExchangeMatch_cashMovementId_idx" ON "ExchangeMatch"("cashMovementId");

CREATE TABLE "DayCloseAdjustment" (
  "id" TEXT NOT NULL,
  "dayCloseId" TEXT NOT NULL,
  "accountId" TEXT NOT NULL,
  "amountPaise" BIGINT NOT NULL,
  "reason" TEXT NOT NULL,
  "state" TEXT NOT NULL DEFAULT 'REQUESTED',
  "requestedById" TEXT NOT NULL,
  "approvedById" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "approvedAt" TIMESTAMP(3),
  CONSTRAINT "DayCloseAdjustment_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "DayCloseAdjustment_nonzero_amount" CHECK ("amountPaise"<>0),
  CONSTRAINT "DayCloseAdjustment_reason_check" CHECK (length(btrim("reason"))>0),
  CONSTRAINT "DayCloseAdjustment_state_check" CHECK ("state" IN ('REQUESTED','APPROVED','REJECTED')),
  CONSTRAINT "DayCloseAdjustment_dayCloseId_fkey" FOREIGN KEY ("dayCloseId") REFERENCES "DayClose"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "DayCloseAdjustment_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "CashLedgerAccount"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "DayCloseAdjustment_requestedById_fkey" FOREIGN KEY ("requestedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "DayCloseAdjustment_approvedById_fkey" FOREIGN KEY ("approvedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "DayCloseAdjustment_dayCloseId_state_idx" ON "DayCloseAdjustment"("dayCloseId","state");
CREATE INDEX "DayCloseAdjustment_accountId_createdAt_idx" ON "DayCloseAdjustment"("accountId","createdAt");

CREATE TABLE "DayCloseAdjustmentLot" (
  "adjustmentId" TEXT NOT NULL,
  "lotId" TEXT NOT NULL,
  "side" TEXT NOT NULL,
  "amountPaise" BIGINT NOT NULL,
  CONSTRAINT "DayCloseAdjustmentLot_pkey" PRIMARY KEY ("adjustmentId","lotId","side"),
  CONSTRAINT "DayCloseAdjustmentLot_positive_amount" CHECK ("amountPaise">0),
  CONSTRAINT "DayCloseAdjustmentLot_side_check" CHECK ("side" IN ('IN','OUT')),
  CONSTRAINT "DayCloseAdjustmentLot_adjustmentId_fkey" FOREIGN KEY ("adjustmentId") REFERENCES "DayCloseAdjustment"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "DayCloseAdjustmentLot_lotId_fkey" FOREIGN KEY ("lotId") REFERENCES "CashLot"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE TABLE "CashOpeningReview" (
  "id" TEXT NOT NULL,
  "openingBalanceId" TEXT NOT NULL,
  "custodyAccountId" TEXT NOT NULL,
  "direction" TEXT NOT NULL,
  "amountPaise" BIGINT NOT NULL,
  "openingState" TEXT NOT NULL,
  "reviewState" TEXT NOT NULL DEFAULT 'UNRESOLVED',
  "classification" TEXT,
  "reason" TEXT,
  "reviewedById" TEXT,
  "reviewedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CashOpeningReview_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "CashOpeningReview_openingBalanceId_key" UNIQUE ("openingBalanceId"),
  CONSTRAINT "CashOpeningReview_positive_amount" CHECK ("amountPaise">0),
  CONSTRAINT "CashOpeningReview_direction_check" CHECK ("direction"='TO_PAY'),
  CONSTRAINT "CashOpeningReview_state_check" CHECK ("reviewState" IN ('UNRESOLVED','LIABILITY','PHYSICAL_CASH','RESOLVED','HISTORICAL')),
  CONSTRAINT "CashOpeningReview_openingBalanceId_fkey" FOREIGN KEY ("openingBalanceId") REFERENCES "OpeningBalance"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "CashOpeningReview_custodyAccountId_fkey" FOREIGN KEY ("custodyAccountId") REFERENCES "CustodyAccount"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "CashOpeningReview_reviewedById_fkey" FOREIGN KEY ("reviewedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "CashOpeningReview_custodyAccountId_reviewState_idx" ON "CashOpeningReview"("custodyAccountId","reviewState");

CREATE TABLE "CashLedgerBackfillCheck" (
  "id" TEXT NOT NULL,
  "cashLedgerAccountId" TEXT NOT NULL,
  "legacyBalancePaise" BIGINT NOT NULL,
  "shadowBalancePaise" BIGINT NOT NULL,
  "unresolvedPaise" BIGINT NOT NULL DEFAULT 0,
  "differencePaise" BIGINT NOT NULL,
  "status" TEXT NOT NULL,
  "details" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CashLedgerBackfillCheck_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "CashLedgerBackfillCheck_status_check" CHECK ("status" IN ('MATCHED','BLOCKED','MISMATCH')),
  CONSTRAINT "CashLedgerBackfillCheck_accountId_fkey" FOREIGN KEY ("cashLedgerAccountId") REFERENCES "CashLedgerAccount"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "CashLedgerBackfillCheck_accountId_createdAt_idx" ON "CashLedgerBackfillCheck"("cashLedgerAccountId","createdAt");

INSERT INTO "CustodyAccount" ("id","name","owner","kind","active","createdAt","updatedAt")
SELECT 'ledger-home-custody','Home Custody','Owner','HOME',true,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP
WHERE NOT EXISTS (SELECT 1 FROM "CustodyAccount" WHERE "name"='Home Custody');
INSERT INTO "CustodyAccount" ("id","name","owner","kind","active","createdAt","updatedAt")
SELECT 'ledger-office-cash-box','Office Cash Box','Office Custodian','OFFICE',true,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP
WHERE NOT EXISTS (SELECT 1 FROM "CustodyAccount" WHERE "name"='Office Cash Box');
INSERT INTO "CustodyAccount" ("id","name","owner","kind","active","createdAt","updatedAt")
SELECT 'custody-pool','Cash Pool','Accounts','POOL',true,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP
WHERE NOT EXISTS (SELECT 1 FROM "CustodyAccount" WHERE "name"='Cash Pool');

DO $$
DECLARE pool_count INTEGER;
BEGIN
  SELECT COUNT(*) INTO pool_count
  FROM "CustodyAccount"
  WHERE "kind"='POOL' OR "name"='Cash Pool';
  IF pool_count<>1 THEN
    RAISE EXCEPTION 'Phase 4 requires exactly one existing or newly created Cash Pool custody account; found %',pool_count;
  END IF;
END $$;

INSERT INTO "CashLedgerAccount" ("id","name","kind","legacyCustodyId","active","createdAt","updatedAt")
SELECT 'cash-account-' || custody."id",
       custody."name",
       CASE WHEN custody."kind"='POOL' OR custody."name"='Cash Pool' THEN 'POOL' ELSE 'CUSTODY' END,
       custody."id", custody."active", CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "CustodyAccount" AS custody
ON CONFLICT ("legacyCustodyId") DO UPDATE SET
  "name"=EXCLUDED."name",
  "kind"=EXCLUDED."kind",
  "active"=EXCLUDED."active",
  "updatedAt"=CURRENT_TIMESTAMP;

CREATE FUNCTION "assert_cash_movement_lot_totals"() RETURNS trigger AS $$
DECLARE
  target_movement_id TEXT;
  movement_row "CashMovement"%ROWTYPE;
  out_total BIGINT;
  in_total BIGINT;
  latest_state TEXT;
BEGIN
  IF TG_TABLE_NAME='CashMovement' THEN
    target_movement_id := NEW."id";
  ELSIF TG_OP='DELETE' THEN
    target_movement_id := OLD."movementId";
  ELSE
    target_movement_id := NEW."movementId";
  END IF;

  SELECT * INTO movement_row FROM "CashMovement" WHERE "id"=target_movement_id;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  SELECT COALESCE(SUM("amountPaise") FILTER (WHERE "side"='OUT'),0),
         COALESCE(SUM("amountPaise") FILTER (WHERE "side"='IN'),0)
    INTO out_total,in_total
    FROM "MovementLot" WHERE "movementId"=target_movement_id;
  SELECT "state" INTO latest_state FROM "CashMovementEvent"
    WHERE "movementId"=target_movement_id ORDER BY "createdAt" DESC,"id" DESC LIMIT 1;

  IF (out_total>0 AND out_total<>movement_row."amountPaise")
     OR (in_total>0 AND in_total<>movement_row."amountPaise") THEN
    RAISE EXCEPTION 'Movement % has lot allocation totals that do not equal its amount',target_movement_id;
  END IF;
  IF movement_row."fromAccountId" IS NOT NULL AND out_total<>movement_row."amountPaise" THEN
    RAISE EXCEPTION 'Movement % is missing its source lot allocation',target_movement_id;
  END IF;
  IF movement_row."toAccountId" IS NOT NULL
     AND COALESCE(latest_state,'ACKNOWLEDGED') NOT IN ('IN_TRANSIT','REJECTED')
     AND in_total<>movement_row."amountPaise" THEN
    RAISE EXCEPTION 'Movement % is missing its destination lot allocation',target_movement_id;
  END IF;
  IF EXISTS (
    SELECT 1 FROM "MovementLot" AS allocation
    WHERE allocation."movementId"=target_movement_id
      AND ((allocation."side"='OUT' AND movement_row."fromAccountId" IS NOT NULL
            AND allocation."accountId"<>movement_row."fromAccountId")
        OR (allocation."side"='IN' AND movement_row."toAccountId" IS NOT NULL
            AND allocation."accountId"<>movement_row."toAccountId"))
  ) THEN
    RAISE EXCEPTION 'Movement % has lot rows on an unexpected account',target_movement_id;
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE CONSTRAINT TRIGGER "CashMovement_lot_totals_check"
AFTER INSERT ON "CashMovement"
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION "assert_cash_movement_lot_totals"();
CREATE CONSTRAINT TRIGGER "MovementLot_lot_totals_check"
AFTER INSERT OR UPDATE OR DELETE ON "MovementLot"
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION "assert_cash_movement_lot_totals"();

CREATE FUNCTION "reject_posted_money_mutation"() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'Posted shadow-ledger rows are append-only; post a linked correction instead';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "CashLot_append_only" BEFORE UPDATE OR DELETE ON "CashLot"
FOR EACH ROW EXECUTE FUNCTION "reject_posted_money_mutation"();
CREATE TRIGGER "CashMovement_append_only" BEFORE UPDATE OR DELETE ON "CashMovement"
FOR EACH ROW EXECUTE FUNCTION "reject_posted_money_mutation"();
CREATE TRIGGER "MovementLot_append_only" BEFORE UPDATE OR DELETE ON "MovementLot"
FOR EACH ROW EXECUTE FUNCTION "reject_posted_money_mutation"();
CREATE TRIGGER "CashMovementEvent_append_only" BEFORE UPDATE OR DELETE ON "CashMovementEvent"
FOR EACH ROW EXECUTE FUNCTION "reject_posted_money_mutation"();
CREATE TRIGGER "BankEntry_append_only" BEFORE UPDATE OR DELETE ON "BankEntry"
FOR EACH ROW EXECUTE FUNCTION "reject_posted_money_mutation"();
CREATE TRIGGER "ExchangeMatch_append_only" BEFORE UPDATE OR DELETE ON "ExchangeMatch"
FOR EACH ROW EXECUTE FUNCTION "reject_posted_money_mutation"();
