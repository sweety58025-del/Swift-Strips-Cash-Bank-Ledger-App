DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "ExchangeMatch") THEN
    RAISE EXCEPTION 'Cannot add required match dates to pre-existing ExchangeMatch rows; reconcile them before migration';
  END IF;
END $$;

ALTER TABLE "ExchangeMatch"
  ADD COLUMN "date" DATE NOT NULL,
  ADD COLUMN "userId" TEXT,
  ADD COLUMN "reversesId" TEXT,
  ADD CONSTRAINT "ExchangeMatch_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "ExchangeMatch_reversesId_fkey"
    FOREIGN KEY ("reversesId") REFERENCES "ExchangeMatch"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE UNIQUE INDEX "ExchangeMatch_one_reversal_per_original_key"
  ON "ExchangeMatch"("reversesId") WHERE "reversesId" IS NOT NULL;
CREATE INDEX "ExchangeMatch_date_idx" ON "ExchangeMatch"("date");

CREATE FUNCTION "lock_and_validate_exchange_match"() RETURNS trigger AS $$
DECLARE
  bank_direction TEXT;
  bank_state TEXT;
  bank_vendor_id TEXT;
  bank_amount BIGINT;
  cash_vendor_id TEXT;
  cash_amount BIGINT;
  original "ExchangeMatch"%ROWTYPE;
BEGIN
  SELECT "direction","state","vendorId","amountPaise"
    INTO bank_direction,bank_state,bank_vendor_id,bank_amount
    FROM "BankEntry" WHERE "id"=NEW."bankEntryId" FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Exchange match bank entry does not exist'; END IF;
  IF bank_direction NOT IN ('OUT','IN') THEN
    RAISE EXCEPTION 'Exchange match bank entry has an invalid direction';
  END IF;
  IF bank_state<>'POSTED' THEN
    RAISE EXCEPTION 'Only posted bank entries can be matched';
  END IF;

  IF NEW."cashReceiptId" IS NOT NULL THEN
    SELECT "vendorId","amountPaise" INTO cash_vendor_id,cash_amount
      FROM "CashReceipt" WHERE "id"=NEW."cashReceiptId" AND "isReversal"=false AND "state"<>'REVERSED' FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Exchange match cash receipt does not exist or is not matchable'; END IF;
    IF bank_direction<>'OUT' THEN RAISE EXCEPTION 'Outgoing bank entries can only match cash receipts'; END IF;
  ELSE
    SELECT "vendorId","amountPaise" INTO cash_vendor_id,cash_amount
      FROM "CashMovement" WHERE "id"=NEW."cashMovementId" AND "type"='PAYMENT' FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Exchange match cash payment does not exist'; END IF;
    IF bank_direction<>'IN' THEN RAISE EXCEPTION 'Incoming bank entries can only match cash payments'; END IF;
  END IF;

  IF bank_vendor_id IS NULL OR cash_vendor_id IS NULL OR bank_vendor_id<>cash_vendor_id THEN
    RAISE EXCEPTION 'Exchange match bank and cash sides must belong to the same vendor';
  END IF;
  IF NEW."amountPaise">bank_amount OR NEW."amountPaise">cash_amount THEN
    RAISE EXCEPTION 'Exchange match amount exceeds one of its source entries';
  END IF;

  IF NEW."reversesId" IS NOT NULL THEN
    SELECT * INTO original FROM "ExchangeMatch" WHERE "id"=NEW."reversesId" FOR UPDATE;
    IF NOT FOUND
       OR original."bankEntryId"<>NEW."bankEntryId"
       OR original."cashReceiptId" IS DISTINCT FROM NEW."cashReceiptId"
       OR original."cashMovementId" IS DISTINCT FROM NEW."cashMovementId"
       OR original."amountPaise"<>NEW."amountPaise"
       OR original."reversesId" IS NOT NULL THEN
      RAISE EXCEPTION 'Exchange match reversal must exactly reverse one original match';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "ExchangeMatch_lock_targets"
BEFORE INSERT ON "ExchangeMatch"
FOR EACH ROW EXECUTE FUNCTION "lock_and_validate_exchange_match"();

CREATE FUNCTION "assert_exchange_match_totals"() RETURNS trigger AS $$
DECLARE
  bank_total BIGINT;
  cash_total BIGINT;
  bank_amount BIGINT;
  cash_amount BIGINT;
BEGIN
  SELECT "amountPaise" INTO bank_amount FROM "BankEntry" WHERE "id"=NEW."bankEntryId";
  SELECT COALESCE(SUM(match."amountPaise"),0) INTO bank_total
    FROM "ExchangeMatch" m
    WHERE m."bankEntryId"=NEW."bankEntryId"
      AND m."reversesId" IS NULL
      AND NOT EXISTS (SELECT 1 FROM "ExchangeMatch" reversal WHERE reversal."reversesId"=m."id");

  IF NEW."cashReceiptId" IS NOT NULL THEN
    SELECT "amountPaise" INTO cash_amount FROM "CashReceipt" WHERE "id"=NEW."cashReceiptId";
    SELECT COALESCE(SUM(match."amountPaise"),0) INTO cash_total
      FROM "ExchangeMatch" m
      WHERE m."cashReceiptId"=NEW."cashReceiptId"
        AND m."reversesId" IS NULL
        AND NOT EXISTS (SELECT 1 FROM "ExchangeMatch" reversal WHERE reversal."reversesId"=m."id");
  ELSE
    SELECT "amountPaise" INTO cash_amount FROM "CashMovement" WHERE "id"=NEW."cashMovementId";
    SELECT COALESCE(SUM(match."amountPaise"),0) INTO cash_total
      FROM "ExchangeMatch" m
      WHERE m."cashMovementId"=NEW."cashMovementId"
        AND m."reversesId" IS NULL
        AND NOT EXISTS (SELECT 1 FROM "ExchangeMatch" reversal WHERE reversal."reversesId"=m."id");
  END IF;

  IF bank_total>bank_amount OR cash_total>cash_amount THEN
    RAISE EXCEPTION 'Active exchange matches exceed a bank or cash entry amount';
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE CONSTRAINT TRIGGER "ExchangeMatch_totals_check"
AFTER INSERT ON "ExchangeMatch"
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION "assert_exchange_match_totals"();
