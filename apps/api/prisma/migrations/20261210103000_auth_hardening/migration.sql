CREATE TABLE "AuthRecoveryCode" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "codeHash" TEXT NOT NULL,
  "usedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "AuthRecoveryCode_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "AuthRecoveryCode_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "AuthRecoveryCode_codeHash_key" ON "AuthRecoveryCode"("codeHash");
CREATE INDEX "AuthRecoveryCode_userId_usedAt_idx" ON "AuthRecoveryCode"("userId","usedAt");
CREATE TABLE "AuthLoginAttempt" (
  "key" TEXT NOT NULL,
  "failedAttempts" INTEGER NOT NULL DEFAULT 0,
  "lockedUntil" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "AuthLoginAttempt_pkey" PRIMARY KEY ("key")
);
CREATE TABLE "AuthPasswordResetRequest" (
  "id" TEXT NOT NULL,
  "email" TEXT NOT NULL,
  "requestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "handledAt" TIMESTAMP(3),
  "handledById" TEXT,
  CONSTRAINT "AuthPasswordResetRequest_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "AuthPasswordResetRequest_handledById_fkey"
    FOREIGN KEY ("handledById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE INDEX "AuthPasswordResetRequest_handledAt_requestedAt_idx"
  ON "AuthPasswordResetRequest"("handledAt","requestedAt");
