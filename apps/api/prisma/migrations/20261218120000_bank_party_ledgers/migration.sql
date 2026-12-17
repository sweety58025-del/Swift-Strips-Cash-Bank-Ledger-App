DROP INDEX "CashMovementEvent_one_terminal_state_key";
CREATE UNIQUE INDEX "CashMovementEvent_one_terminal_state_key"
  ON "CashMovementEvent"("movementId")
  WHERE "state" IN ('ACKNOWLEDGED','REJECTED');
