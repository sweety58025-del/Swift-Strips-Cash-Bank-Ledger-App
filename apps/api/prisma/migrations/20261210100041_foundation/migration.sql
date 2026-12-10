-- CreateEnum
CREATE TYPE "Role" AS ENUM ('OWNER', 'CEO', 'ACCOUNTS');

-- CreateEnum
CREATE TYPE "VendorStatus" AS ENUM ('ACTIVE', 'DISPUTED', 'BLOCKED', 'ARCHIVED');

-- CreateEnum
CREATE TYPE "EntryState" AS ENUM ('DRAFT', 'POSTED', 'PARTLY_DISTRIBUTED', 'FULLY_DISTRIBUTED', 'REVERSED', 'REQUESTED', 'APPROVED', 'REJECTED', 'COUNTED', 'CLOSED');

-- CreateTable
CREATE TABLE "User" (
    "id" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "passwordHash" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "role" "Role" NOT NULL,
    "totpSecret" TEXT,
    "totpEnabled" BOOLEAN NOT NULL DEFAULT false,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "refreshToken" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "User_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Vendor" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "bankHolder" TEXT NOT NULL,
    "bankName" TEXT NOT NULL,
    "accountNoEncrypted" TEXT NOT NULL,
    "accountNoLast4" TEXT NOT NULL,
    "ifsc" TEXT NOT NULL,
    "gstinPan" TEXT,
    "status" "VendorStatus" NOT NULL DEFAULT 'ACTIVE',
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Vendor_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BankAccount" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "bankName" TEXT NOT NULL,
    "accountNo" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BankAccount_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BankTransfer" (
    "id" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "bankAccountId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "date" TIMESTAMP(3) NOT NULL,
    "amountPaise" BIGINT NOT NULL,
    "utr" TEXT NOT NULL,
    "purpose" TEXT NOT NULL,
    "invoiceNo" TEXT,
    "remarks" TEXT,
    "proofUrl" TEXT,
    "state" "EntryState" NOT NULL DEFAULT 'POSTED',
    "reversalId" TEXT,
    "idempotencyKey" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BankTransfer_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CashReceipt" (
    "id" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "date" TIMESTAMP(3) NOT NULL,
    "amountPaise" BIGINT NOT NULL,
    "receivedBy" TEXT NOT NULL,
    "purpose" TEXT NOT NULL,
    "proofUrl" TEXT,
    "remarks" TEXT,
    "state" "EntryState" NOT NULL DEFAULT 'PARTLY_DISTRIBUTED',
    "reversalId" TEXT,
    "idempotencyKey" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CashReceipt_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CustodyAccount" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "owner" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CustodyAccount_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CashDistribution" (
    "id" TEXT NOT NULL,
    "receiptId" TEXT NOT NULL,
    "custodyId" TEXT NOT NULL,
    "amountPaise" BIGINT NOT NULL,
    "date" TIMESTAMP(3) NOT NULL,
    "handedTo" TEXT NOT NULL,
    "acknowledgement" TEXT,
    "acknowledged" BOOLEAN NOT NULL DEFAULT false,
    "state" "EntryState" NOT NULL DEFAULT 'REQUESTED',
    "idempotencyKey" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CashDistribution_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CustodyEntry" (
    "id" TEXT NOT NULL,
    "custodyId" TEXT NOT NULL,
    "direction" TEXT NOT NULL,
    "amountPaise" BIGINT NOT NULL,
    "reason" TEXT NOT NULL,
    "linkedRecord" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CustodyEntry_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Reversal" (
    "id" TEXT NOT NULL,
    "requesterId" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "state" "EntryState" NOT NULL DEFAULT 'REQUESTED',
    "entityType" TEXT NOT NULL,
    "entityId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Reversal_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AuditLog" (
    "id" TEXT NOT NULL,
    "userId" TEXT,
    "action" TEXT NOT NULL,
    "entity" TEXT NOT NULL,
    "entityId" TEXT,
    "beforeJson" TEXT,
    "afterJson" TEXT,
    "ip" TEXT,
    "timestamp" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AuditLog_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "User_email_key" ON "User"("email");

-- CreateIndex
CREATE UNIQUE INDEX "Vendor_phone_key" ON "Vendor"("phone");

-- CreateIndex
CREATE UNIQUE INDEX "BankAccount_bankName_accountNo_key" ON "BankAccount"("bankName", "accountNo");

-- CreateIndex
CREATE UNIQUE INDEX "BankTransfer_idempotencyKey_key" ON "BankTransfer"("idempotencyKey");

-- CreateIndex
CREATE INDEX "BankTransfer_vendorId_date_idx" ON "BankTransfer"("vendorId", "date");

-- CreateIndex
CREATE UNIQUE INDEX "BankTransfer_bankAccountId_utr_key" ON "BankTransfer"("bankAccountId", "utr");

-- CreateIndex
CREATE UNIQUE INDEX "CashReceipt_idempotencyKey_key" ON "CashReceipt"("idempotencyKey");

-- CreateIndex
CREATE INDEX "CashReceipt_vendorId_date_idx" ON "CashReceipt"("vendorId", "date");

-- CreateIndex
CREATE UNIQUE INDEX "CustodyAccount_name_key" ON "CustodyAccount"("name");

-- CreateIndex
CREATE UNIQUE INDEX "CashDistribution_idempotencyKey_key" ON "CashDistribution"("idempotencyKey");

-- CreateIndex
CREATE INDEX "CashDistribution_receiptId_idx" ON "CashDistribution"("receiptId");

-- CreateIndex
CREATE INDEX "AuditLog_timestamp_idx" ON "AuditLog"("timestamp");

-- AddForeignKey
ALTER TABLE "BankTransfer" ADD CONSTRAINT "BankTransfer_reversalId_fkey" FOREIGN KEY ("reversalId") REFERENCES "Reversal"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BankTransfer" ADD CONSTRAINT "BankTransfer_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BankTransfer" ADD CONSTRAINT "BankTransfer_bankAccountId_fkey" FOREIGN KEY ("bankAccountId") REFERENCES "BankAccount"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BankTransfer" ADD CONSTRAINT "BankTransfer_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CashReceipt" ADD CONSTRAINT "CashReceipt_reversalId_fkey" FOREIGN KEY ("reversalId") REFERENCES "Reversal"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CashReceipt" ADD CONSTRAINT "CashReceipt_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CashReceipt" ADD CONSTRAINT "CashReceipt_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CashDistribution" ADD CONSTRAINT "CashDistribution_receiptId_fkey" FOREIGN KEY ("receiptId") REFERENCES "CashReceipt"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CashDistribution" ADD CONSTRAINT "CashDistribution_custodyId_fkey" FOREIGN KEY ("custodyId") REFERENCES "CustodyAccount"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CustodyEntry" ADD CONSTRAINT "CustodyEntry_custodyId_fkey" FOREIGN KEY ("custodyId") REFERENCES "CustodyAccount"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Reversal" ADD CONSTRAINT "Reversal_requesterId_fkey" FOREIGN KEY ("requesterId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AuditLog" ADD CONSTRAINT "AuditLog_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
