CREATE FUNCTION "sync_bank_entry_from_transfer"() RETURNS trigger AS $$
DECLARE
  original_entry_id TEXT;
BEGIN
  IF NEW."isReversal"=true AND NEW."reversesId" IS NOT NULL THEN
    SELECT "id" INTO original_entry_id
    FROM "BankEntry"
    WHERE "legacyBankTransferId"=NEW."reversesId";
    IF original_entry_id IS NULL THEN
      RAISE EXCEPTION 'Original bank entry must be backfilled before its reversal';
    END IF;
  END IF;

  INSERT INTO "BankEntry" (
    "id","bankAccountId","vendorId","direction","date","amountPaise","utr","purpose",
    "state","createdById","idempotencyKey","legacyBankTransferId","reversesId","createdAt"
  ) VALUES (
    'backfill:bank-transfer:' || NEW."id",NEW."bankAccountId",NEW."vendorId",
    CASE WHEN NEW."isReversal" THEN 'IN' ELSE 'OUT' END,NEW."date"::date,
    NEW."amountPaise",NEW."utr",NEW."purpose",
    CASE WHEN NEW."isReversal" THEN 'REVERSAL' ELSE NEW."state"::text END,
    NEW."userId",'legacy-backfill:bank-transfer:' || NEW."id",NEW."id",original_entry_id,NEW."createdAt"
  );
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "BankTransfer_sync_bank_entry"
AFTER INSERT ON "BankTransfer"
FOR EACH ROW EXECUTE FUNCTION "sync_bank_entry_from_transfer"();
