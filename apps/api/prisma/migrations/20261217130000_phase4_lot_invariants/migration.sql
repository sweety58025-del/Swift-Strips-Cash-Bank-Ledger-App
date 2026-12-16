ALTER TABLE "CashMovement"
  ADD COLUMN "sequence" BIGSERIAL NOT NULL,
  ADD CONSTRAINT "CashMovement_sequence_key" UNIQUE ("sequence"),
  ADD CONSTRAINT "CashMovement_has_account_check"
    CHECK ("fromAccountId" IS NOT NULL OR "toAccountId" IS NOT NULL),
  ADD CONSTRAINT "CashMovement_source_pair_check"
    CHECK (("sourceType" IS NULL) = ("sourceId" IS NULL));

CREATE INDEX "CashMovement_effectiveDate_sequence_idx"
  ON "CashMovement"("effectiveDate","sequence");

CREATE FUNCTION "assert_cash_lot_balances_nonnegative"() RETURNS trigger AS $$
DECLARE
  target_movement_id TEXT;
  invalid_lot TEXT;
BEGIN
  IF TG_TABLE_NAME='CashMovement' THEN
    target_movement_id := NEW."id";
  ELSIF TG_OP='DELETE' THEN
    target_movement_id := OLD."movementId";
  ELSE
    target_movement_id := NEW."movementId";
  END IF;

  IF EXISTS (
    SELECT 1
    FROM "MovementLot" allocation
    JOIN "CashMovement" movement ON movement."id"=allocation."movementId"
    JOIN "CashLot" lot ON lot."id"=allocation."lotId"
    WHERE movement."id"=target_movement_id
      AND movement."effectiveDate"<lot."sourceDate"
  ) THEN
    RAISE EXCEPTION 'A cash lot cannot be used before its source date';
  END IF;

  WITH deltas AS (
    SELECT allocation."accountId",allocation."lotId",movement."effectiveDate",movement."sequence",
      SUM(CASE WHEN allocation."side"='IN' THEN allocation."amountPaise" ELSE -allocation."amountPaise" END) AS delta
    FROM "MovementLot" allocation
    JOIN "CashMovement" movement ON movement."id"=allocation."movementId"
    WHERE allocation."lotId" IN (
      SELECT affected."lotId" FROM "MovementLot" affected WHERE affected."movementId"=target_movement_id
    )
    GROUP BY allocation."accountId",allocation."lotId",movement."effectiveDate",movement."sequence"
  ),
  running AS (
    SELECT "accountId","lotId",
      SUM(delta) OVER (PARTITION BY "accountId","lotId" ORDER BY "effectiveDate","sequence") AS balance
    FROM deltas
  )
  SELECT "lotId" INTO invalid_lot FROM running WHERE balance<0 LIMIT 1;
  IF invalid_lot IS NOT NULL THEN
    RAISE EXCEPTION 'Cash lot % would have a negative historical balance',invalid_lot;
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE CONSTRAINT TRIGGER "CashMovement_lot_balances_check"
AFTER INSERT ON "CashMovement"
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION "assert_cash_lot_balances_nonnegative"();
CREATE CONSTRAINT TRIGGER "MovementLot_lot_balances_check"
AFTER INSERT OR UPDATE OR DELETE ON "MovementLot"
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION "assert_cash_lot_balances_nonnegative"();
