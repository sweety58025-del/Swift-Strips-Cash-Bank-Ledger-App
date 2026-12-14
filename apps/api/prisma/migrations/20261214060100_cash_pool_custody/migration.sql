INSERT INTO "CustodyAccount" ("id","name","owner","kind","active","createdAt","updatedAt")
VALUES ('custody-pool','Cash Pool','Accounts','POOL',true,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
ON CONFLICT ("name") DO NOTHING;
