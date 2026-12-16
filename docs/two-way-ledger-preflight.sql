-- Read-only checks for the phase-3 schema before a phase-4 shadow backfill.
-- Run against an isolated copy of the database; do not infer production
-- readiness from a clean local test database.
BEGIN TRANSACTION READ ONLY;

-- Must return no rows: the phase-3 index normalizes case and whitespace.
WITH normalized AS (
  SELECT "id",
    upper(regexp_replace(btrim("utr"), '[[:space:]]+', '', 'g')) AS "normalizedUtr"
  FROM "BankTransfer"
  WHERE "isReversal"=false
)
SELECT "normalizedUtr",COUNT(*) AS "rowCount",array_agg("id" ORDER BY "id") AS "transferIds"
FROM normalized
GROUP BY "normalizedUtr"
HAVING COUNT(*)>1 OR "normalizedUtr"='';

-- Must return no rows: each active idempotency key belongs to one reversal.
SELECT "idempotencyKey",COUNT(*) AS "rowCount",array_agg("id" ORDER BY "id") AS "reversalIds"
FROM "Reversal"
WHERE "idempotencyKey" IS NOT NULL
GROUP BY "idempotencyKey"
HAVING COUNT(*)>1;

-- Must return no rows: only one requested or approved reversal per source.
SELECT "entityType","entityId",COUNT(*) AS "rowCount",array_agg("id" ORDER BY "id") AS "reversalIds"
FROM "Reversal"
WHERE "state" IN ('REQUESTED','APPROVED')
GROUP BY "entityType","entityId"
HAVING COUNT(*)>1;

-- Must return no rows: each bank transfer and receipt is reversed at most once.
SELECT 'BankTransfer' AS "entityType","reversesId",COUNT(*) AS "rowCount",array_agg("id" ORDER BY "id") AS "reversalIds"
FROM "BankTransfer"
WHERE "isReversal"=true AND "reversesId" IS NOT NULL
GROUP BY "reversesId"
HAVING COUNT(*)>1
UNION ALL
SELECT 'CashReceipt',"reversesId",COUNT(*),array_agg("id" ORDER BY "id")
FROM "CashReceipt"
WHERE "isReversal"=true AND "reversesId" IS NOT NULL
GROUP BY "reversesId"
HAVING COUNT(*)>1
UNION ALL
SELECT 'VendorLedgerEntry',"reversesId",COUNT(*),array_agg("id" ORDER BY "id")
FROM "VendorLedgerEntry"
WHERE "isReversal"=true AND "reversesId" IS NOT NULL
GROUP BY "reversesId"
HAVING COUNT(*)>1;

-- Must return no rows: every persisted reversal points to a source row.
SELECT "id","entityType","entityId","state"
FROM "Reversal" r
WHERE
  ("entityType"='BankTransfer' AND NOT EXISTS (SELECT 1 FROM "BankTransfer" s WHERE s."id"=r."entityId"))
  OR ("entityType"='CashReceipt' AND NOT EXISTS (SELECT 1 FROM "CashReceipt" s WHERE s."id"=r."entityId"))
  OR ("entityType"='VendorLedgerEntry' AND NOT EXISTS (SELECT 1 FROM "VendorLedgerEntry" s WHERE s."id"=r."entityId"))
  OR ("entityType"='CashDistribution' AND NOT EXISTS (SELECT 1 FROM "CashDistribution" s WHERE s."id"=r."entityId"))
  OR ("entityType"='CustodyMovement' AND NOT EXISTS (
    SELECT 1 FROM "CustodyEntry" s WHERE s."id"=r."entityId" OR s."linkedRecord"=r."entityId"
  ))
  OR "entityType" NOT IN ('BankTransfer','CashReceipt','VendorLedgerEntry','CashDistribution','CustodyMovement');

-- Must return no rows before lot creation: imported money rows must be positive.
SELECT 'BankTransfer' AS "sourceType","id","amountPaise" FROM "BankTransfer" WHERE "amountPaise"<=0
UNION ALL
SELECT 'CashReceipt',"id","amountPaise" FROM "CashReceipt" WHERE "amountPaise"<=0
UNION ALL
SELECT 'CashDistribution',"id","amountPaise" FROM "CashDistribution" WHERE "amountPaise"<=0
UNION ALL
SELECT 'VendorLedgerEntry',"id","amountPaise" FROM "VendorLedgerEntry" WHERE "amountPaise"<=0
UNION ALL
SELECT 'CustodyEntry',"id","amountPaise" FROM "CustodyEntry" WHERE "amountPaise"<=0;

-- Must return no rows: movement backfill only understands these legacy sides.
SELECT "id","custodyId","direction","reason","amountPaise"
FROM "CustodyEntry"
WHERE "direction" NOT IN ('in','out');

-- Must return no rows: distributions cannot allocate more than a receipt or
-- reverse more than has been allocated.
SELECT r."id" AS "receiptId",r."amountPaise" AS "receiptPaise",
  SUM(COALESCE(d."amountPaise",0)) AS "distributedPaise",
  SUM(COALESCE(dr."amountPaise",0)) AS "reversedPaise"
FROM "CashReceipt" r
LEFT JOIN "CashDistribution" d ON d."receiptId"=r."id"
LEFT JOIN "CashDistributionReversal" dr ON dr."distributionId"=d."id"
GROUP BY r."id",r."amountPaise"
HAVING SUM(COALESCE(d."amountPaise",0))>r."amountPaise"
  OR SUM(COALESCE(dr."amountPaise",0))>SUM(COALESCE(d."amountPaise",0));

-- Review all TO_PAY openings with the Owner before cutover; do not turn these
-- signed liabilities/shortages into negative cash lots.
SELECT o."id",o."custodyId",c."name" AS "custodyName",o."direction",
  o."amountPaise",o."asOfDate",o."state",o."note"
FROM "OpeningBalance" o
LEFT JOIN "CustodyAccount" c ON c."id"=o."custodyId"
WHERE o."direction"='TO_PAY'
ORDER BY o."custodyId",o."asOfDate",o."createdAt";

-- Informational: pending distributions stay pending/in transit and must not be
-- credited to custody during the backfill.
SELECT d."id",d."receiptId",d."custodyId",d."amountPaise",d."date",d."state"
FROM "CashDistribution" d
WHERE d."acknowledged"=false
ORDER BY d."date",d."createdAt",d."id";

-- Must return no rows: legacy custody balances must not be negative on any day.
WITH events AS (
  SELECT e."custodyId",
    (e."date" AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata')::date AS "effectiveDate",
    CASE WHEN e."direction"='in' THEN e."amountPaise" ELSE -e."amountPaise" END AS "deltaPaise",
    e."createdAt",e."id"
  FROM "CustodyEntry" e
  WHERE e."reason"<>'distribution'
  UNION ALL
  SELECT d."custodyId",
    (d."date" AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata')::date,
    d."amountPaise",d."createdAt",d."id"
  FROM "CashDistribution" d
  WHERE d."acknowledged"=true
  UNION ALL
  SELECT d."custodyId",r."date",-r."amountPaise",r."createdAt",r."id"
  FROM "CashDistributionReversal" r
  JOIN "CashDistribution" d ON d."id"=r."distributionId"
  WHERE d."acknowledged"=true
), running AS (
  SELECT "custodyId","effectiveDate","id",
    SUM("deltaPaise") OVER (
      PARTITION BY "custodyId"
      ORDER BY "effectiveDate","createdAt","id"
      ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
    ) AS "balancePaise"
  FROM events
)
SELECT r."custodyId",c."name",r."effectiveDate",r."id",r."balancePaise"
FROM running r
JOIN "CustodyAccount" c ON c."id"=r."custodyId"
WHERE r."balancePaise"<0
ORDER BY r."custodyId",r."effectiveDate",r."id";

COMMIT;
