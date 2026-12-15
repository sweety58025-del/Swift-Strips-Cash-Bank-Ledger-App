ALTER TABLE "BankTransfer"
  ALTER COLUMN "vendorBankAccountId" DROP NOT NULL,
  ALTER COLUMN "bankAccountId" DROP NOT NULL;
