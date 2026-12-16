CREATE OR REPLACE FUNCTION "assert_exchange_match_totals"() RETURNS trigger AS $$
DECLARE
  bank_total BIGINT;
  cash_total BIGINT;
  bank_amount BIGINT;
  cash_amount BIGINT;
BEGIN
  SELECT "amountPaise" INTO bank_amount
    FROM "BankEntry" WHERE "id"=NEW."bankEntryId";
  SELECT COALESCE(SUM(m."amountPaise"),0) INTO bank_total
    FROM "ExchangeMatch" m
    WHERE m."bankEntryId"=NEW."bankEntryId"
      AND m."reversesId" IS NULL
      AND NOT EXISTS (SELECT 1 FROM "ExchangeMatch" reversal WHERE reversal."reversesId"=m."id");

  IF NEW."cashReceiptId" IS NOT NULL THEN
    SELECT "amountPaise" INTO cash_amount FROM "CashReceipt" WHERE "id"=NEW."cashReceiptId";
    SELECT COALESCE(SUM(m."amountPaise"),0) INTO cash_total
      FROM "ExchangeMatch" m
      WHERE m."cashReceiptId"=NEW."cashReceiptId"
        AND m."reversesId" IS NULL
        AND NOT EXISTS (SELECT 1 FROM "ExchangeMatch" reversal WHERE reversal."reversesId"=m."id");
  ELSE
    SELECT "amountPaise" INTO cash_amount FROM "CashMovement" WHERE "id"=NEW."cashMovementId";
    SELECT COALESCE(SUM(m."amountPaise"),0) INTO cash_total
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
