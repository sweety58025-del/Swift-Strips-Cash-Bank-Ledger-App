# Swift Cash Ledger: two-way tracking design

Status: approved design and first-release operating plan. Phase 3 implements
G6–G11; phase 4 adds the shadow schema and guarded backfill; phase 5/6 adds
source-traced Home and Office cash writes and screens. No production database,
seed, or deployment is part of this work.

## 1. Decisions and accounting invariants

- Choose **Option B: cash lots and allocations**. It retains the current API and
  tables during migration while giving every cash unit a traceable origin and
  location. A source column cannot represent mixed-origin transfers and returns.
- Store paise as PostgreSQL `BIGINT`; validate positive amounts at API boundaries.
- Business-effective dates are PostgreSQL `DATE` values interpreted in
  `Asia/Kolkata`. Audit and creation instants are `TIMESTAMPTZ`. Never derive an
  Indian business date from `toISOString()` or the database session timezone.
- During phase 3, legacy `TIMESTAMP WITHOUT TIME ZONE` event columns remain in
  place. API PostgreSQL sessions use UTC, and projections interpret those stored
  timestamps as UTC before deriving the `Asia/Kolkata` business date. Historical
  rows whose original session timezone cannot be established require explicit
  reconciliation before backfill; this assumption must not be silently applied
  to production data.
- No lot balance can be negative. A posting locks every affected account in
  stable ID order, validates balances through all later effective dates, and
  fails rather than moving saved allocations.
- Persist posted money rows append-only. A correction is a separately linked,
  approved reversal; never update or delete the original posted money row.
- A retry with the same idempotency key returns the original result. Reusing the
  key with different content is a conflict.
- An exchange is a many-to-many matching relationship; it does not change the
  posted bank or cash balances.
- One ledger projection/service is the only balance source used by API,
  dashboard, statements, exports, trace, and reconciliation.

## 2. Source of truth by migration stage

| Stage | Balance source of truth | Compatibility / reconciliation |
|---|---|---|
| Before phase 4 | Existing posted records: `BankTransfer`, `CashReceipt`, `VendorLedgerEntry`, `CustodyEntry`, acknowledged `CashDistribution`, and active openings. Current split calculations are known to disagree and are not treated as a unified ledger. | No parallel writes. |
| Phase 3 (G6–G11) | Same existing tables, plus append-only counter-entries created only after an Owner-approved reversal. | Reversal request/decision rows are workflow records, not balance entries. |
| Phase 4 shadow backfill | Existing tables remain the balance source for all user-visible screens. New lots, movements, and matches are shadow data. | Backfill compares each mapped account and blocks on unexplained differences or unresolved `TO_PAY` openings. |
| Phase 5/6 Home and Office release | `CashLot`/`CashMovement`/`MovementLot` are the source for the Home and Office statements and running balances. Other screens retain their existing legacy projections until a separately approved cutover. | Each affected legacy and shadow write commits in one transaction. Reconciliation compares the affected custody accounts and Cash Pool before commit; a mismatch aborts the write. Never add old and new representations together. |
| Later full cutover | A separately approved shared ledger projection becomes the sole source for every cash balance and screen. | Legacy tables become compatibility history. Reconciliation remains available until a restored-copy and staging trial is accepted. |

No phase may expose totals by adding both the old and new representations.

## 3. Target tables and constraints

Existing authentication, audit, vendor master, and encrypted vendor bank-account
tables remain. The following tables are added or normalized in phase 4 onward.

### `CashLedgerAccount`

- `id TEXT PRIMARY KEY`, `name`, `kind` (`POOL` or `CUSTODY`), `active`
- nullable unique `legacyCustodyId` mapping to an existing `CustodyAccount`
- exactly one `POOL` row; one mapped row per legacy custody account.

This is the shadow-ledger account namespace. It gives the unallocated Cash Pool
its own ledger without adding a second visible custody account. Phase 4's
migration also ensures the existing Home Custody and Office Cash Box rows exist
and maps all custody accounts. Legacy balances remain authoritative.

### `Party`

- `id TEXT PRIMARY KEY`
- `name TEXT NOT NULL`
- `kind PartyKind NOT NULL` (`PERSON`, `PLACE`, `EXPENSE_HEAD`, `VENDOR`, `OTHER`)
- `active BOOLEAN NOT NULL DEFAULT true`
- timestamps
- Unique active-name/kind key for selection; inactive parties remain in history.

Cash paid to a named person, place, vendor, or expense head references `partyId`;
free-text notes remain descriptive and are not the ledger counterparty.

### `CashLot`

- `id TEXT PRIMARY KEY`
- `sourceType CashLotSourceType NOT NULL`
- `sourceId TEXT NOT NULL` (receipt, approved opening, or approved surplus)
- `sourceDate DATE NOT NULL`
- `originalAmountPaise BIGINT NOT NULL CHECK (originalAmountPaise > 0)`
- `attributionState` (`ATTRIBUTED`, `UNATTRIBUTED`)
- optional `vendorId`, `createdById`, proof reference, and creation timestamp
- unique `(sourceType, sourceId)` for one lot per source event.

A lot identifies origin, not current location. Existing unprovable sources are
explicitly `UNATTRIBUTED`; migration never guesses a vendor.

### `CashMovement`

- `id TEXT PRIMARY KEY`
- monotonically assigned `sequence BIGSERIAL UNIQUE` for deterministic ordering
- `type CashMovementType NOT NULL` (`OPENING`, `RECEIPT`, `ALLOCATE`, `TRANSFER`,
  `PAYMENT`, `RETURN`, `REVERSAL`, `DAY_CLOSE_ADJUSTMENT`)
- `effectiveDate DATE NOT NULL`
- `fromAccountId` / `toAccountId` (cash account references; nullable only for a
  source/sink event), `partyId`, and optional related movement/payment IDs
- `amountPaise BIGINT NOT NULL CHECK (amountPaise > 0)`
- purpose, proof object key, `userId`, unique `idempotencyKey`, `reversesId`
- timestamps.

Movement facts are append-only. A separate append-only `CashMovementEvent`
records `IN_TRANSIT`, `ACKNOWLEDGED`, `REJECTED`, and reversal decisions; the
current state is a projection of those events, not an update to a posted
movement.

### `MovementLot`

- `movementId`, `lotId`, `accountId`
- `side` (`IN` or `OUT`)
- `amountPaise BIGINT NOT NULL CHECK (amountPaise > 0)`
- primary key `(movementId, lotId, accountId, side)` and foreign keys with
  `ON DELETE RESTRICT`.
- A deferred constraint trigger verifies, at commit, that the sum of the
  applicable `MovementLot` side equals the movement amount and that only legal
  sides/accounts exist for its type. A second deferred trigger checks lot
  source dates and the running balance for each lot/account; any negative
  historical balance rejects the transaction.

An account/lot balance is derived from its `IN` less `OUT` allocations, ordered
by effective date and creation order. Allocate oldest lot first; allow an
explicit lot selection. Lock account rows and lot rows during a spend/transfer.
The same lot IDs are used when returned or restored.

### `CashMovementEvent`

- `id`, `movementId`, state, actor, event timestamp, reason, optional idempotency
  key
- append-only; one allowed transition path per movement; a database constraint
  prevents duplicate terminal transitions.

For a transfer, `OUT` rows immediately debit the sender. Until acknowledgement,
the receiver receives no spendable `IN` rows. The amount is reported as
`IN_TRANSIT` in both account and consolidated reconciliation. Acknowledgement
adds receiver `IN` rows for those same lots. Rejection adds sender `IN` rows for
those same lots; it does not erase the transfer or choose replacement lots.

### `BankEntry`

- `id`, `bankAccountId`, `vendorId` (nullable), `direction` (`OUT`/`IN`)
- `date DATE NOT NULL`, positive `amountPaise BIGINT`, normalized `utr`
- purpose, proof reference, user, state, idempotency key, optional reversal link
- globally unique normalized UTR (case/whitespace insensitive), including
  entries without a selected account; account/date and vendor/date indexes.

Use one table for both bank directions. An outgoing `BankTransfer` is migrated
to an `OUT` entry; incoming bank money is `IN`. A bank account with no opening
balance is labelled **recorded transactions**, not an actual bank balance.
Incoming vendor bank entries are append-only `IN` records. They increase the
vendor balance; an approved linked `OUT` reversal cancels that effect. Outgoing
transfers remain represented in the legacy vendor ledger and are not counted a
second time from their mirrored `BankEntry`.

### `ExchangeMatch`

- `id`, `bankEntryId`
- exactly one of `cashReceiptId` or `cashMovementId` (the latter represents
  cash paid/handed over for incoming bank money)
- positive `amountPaise`, actor, date, idempotency key, optional reversal link
- foreign keys and deferred/locked aggregate validation: active matches cannot
  exceed either bank or cash side; both sides must belong to the same vendor.
  A database trigger locks both source rows before insert, checks the direction
  and vendor, and serializes concurrent partial matches.

Multiple rows permit partial and many-to-many matching. Exchange status is
derived (`OPEN`, `PARTIAL`, `MATCHED`, `DISPUTED`) from active matches.

### Reversal and close records

Extend `Reversal` with idempotency, decision actor/timestamps, and rejection
reason. It identifies a typed immutable source event. `REQUESTED` and `REJECTED`
requests do not write balance rows. Owner or CEO approval validates dependants and
creates append-only counter-entries linked to the source; the original is
unchanged. A reversal with live dependants is blocked with the dependent IDs.
Phase 3 adds a database-enforced single live request/approval per source and
single reversal-per-original constraints, including normalized global UTR
uniqueness. These constraints protect concurrent writers in addition to the
transactional API checks.

`DayClose` records the consolidated physical-cash count, cash-ledger balance,
difference, reason, counting user, approval user, and status. Cash in transit
is reported separately and is not included in the physical count. Owner
approval locks the date; a discrepancy is recorded but never posts an
unattributed adjustment or changes a balance. Recounting before approval is
audited. An explicit, lot-linked adjustment workflow remains deferred.

`CashOpeningReview` preserves every custody `TO_PAY` opening without turning it
into a cash lot. Active and pending rows remain unresolved until Owner
classification; reversed rows are retained as historical review records.
`CashLedgerBackfillCheck` stores old balance, shadow balance, unresolved amount,
difference, and `MATCHED`/`BLOCKED`/`MISMATCH` status per mapped account.

## 3.1 Phase 4 shadow migration and backfill

- The migrations create the shadow tables, constraints and account mappings.
  They create Home Custody and Office Cash Box when absent, map every existing
  custody account, and require exactly one Cash Pool account.
- Run the data backfill explicitly with `npm run db:backfill:cash-ledger` only
  against a rehearsed local/staging copy. It uses a serializable transaction
  and an advisory lock; deterministic legacy IDs make retries idempotent.
- Receipt and approved positive `TO_TAKE` opening lots retain their known
  vendor/source. Acknowledged distributions move the same lot from Cash Pool
  to custody. Pending distributions debit the pool, stay in transit, and do not
  create a receiver-side allocation. Transfers and outflows are rebuilt with
  oldest-first lot allocations; unprovable inbound sources become explicitly
  unattributed lots.
- `TO_PAY` openings are stored in `CashOpeningReview`, not converted into
  negative lots. Their active signed amount is represented separately during
  reconciliation, and any active/pending unresolved review blocks cutover.
- Per-account legacy and shadow balances are compared in the same backfill
  transaction. A mismatch or any negative lot rolls the transaction back.
  A matched account with unresolved `TO_PAY` is recorded as `BLOCKED`, not
  treated as cleared.
- Existing `Exchange.transferIds`/`receiptIds` arrays are not converted into
  amount-bearing matches: they contain no reliable matching amounts. Those
  historical items remain unmatched for manual review.
- This phase does not change application balance reads or writes and does not
  write parallel legacy/new rows. The legacy tables remain authoritative until
  a separately approved write-service phase.

## 4. API and screens

Money writes require authentication, role checks, idempotency, a single
transactional service, a closed-day check, appropriate row/advisory locks, and
an audit event. Accounts may record money and request reversals; Owner or CEO
approves or rejects reversals and close adjustments; CEO remains read/export-only
for ordinary money entry.

First-release routes (phase 5/6):

- `GET /cash-ledger/accounts` and
  `GET /cash-ledger/accounts/:id/entries` provide Home/Office balances,
  date-filtered statements, source lots, running balance, and in-transit cash.
- `POST /cash-movements/:id/returns` records a partial or complete return
  against the original payment and restores its lots in reverse payment order.
- `/custody/transfers/:id/acknowledge|reject` and
  `/distributions/:id/acknowledge|reject` receive or return in-transit cash;
  rejection restores the original lots.
- `GET /approvals/reversals` and `POST /reversals/:id/approve|reject` provide
  the Owner/CEO on-screen reversal decision queue. A request alone changes no
  balance.
- `GET /exchange-matches` reports pending bank/cash amounts and age;
  `POST /exchange-matches` records partial or many-to-many links without
  changing either ledger balance.
- `POST /bank-entries` posts incoming bank money as an append-only `IN` entry;
  it affects the vendor balance and can match to cash payments.
- `GET /day-close`, `POST /day-close/count`, and
  `POST /day-close/:date/approve` record a consolidated cash count, require a
  reason for a nonzero difference, and let an Owner approve and lock the date.

The following target routes remain deferred:

- `POST /day-close/:date/adjustments`
- `GET /ledgers/:kind/:id` with date range, opening balance, pagination, CSV and
  printable output
- `GET /trace/bank-entries/:id`, `GET /trace/cash-movements/:id`

First-release screens:

- Home Custody and Office Cash Box statements: opening before the filter,
  dated source-traced entries, running/closing balance, in-transit total,
  return actions, transfer actions, CSV and print. A proven Exchange link may
  display its UTR; otherwise the row says `UTR not linked` or `unattributed`.
- Owner Approvals: approve or reject a requested reversal with an explicit
  rejection reason. Only Owner or CEO can decide requests.
- Day Close: record the consolidated physical cash count and difference;
  Owner approval locks the selected date without silently adjusting cash.

Delivered screens:

- Vendor, company bank, and party/expense ledgers; vendor statement and
  pending-reconciliation exports in CSV and Excel.
- Vendor proof upload and viewing through role-checked routes; proof files are
  private, size/type checked, and stored outside the database.
- Read-only Settings summary showing only currently enforced rules.

Still-deferred screens:

- Record Money: event type, source/destination, date, purpose, proof, balance
  before/after, chosen lots, and in-transit state.
- Cash Pool and each custodian: complete dated statement and source-lot views.
- Trace timeline from UTR/receipt through every lot movement to use/return.

The existing design system and both themes remain. New pages are not implemented
as placeholders after their phase is approved.

### Deferred gap assignments

- **Phase 7 — Reconciliation and Evidence:** G12 consolidated day-close count,
  difference, Owner approval and date lock, and G13 proof attachment and
  access-controlled viewing are implemented.
- G2 partial/many-to-many vendor bank/cash matching and pending-age reporting
  are implemented through explicit `BankEntry` and `ExchangeMatch` records.
  Incoming bank entries can be posted and matched to cash payments; outgoing
  transfers can be matched to cash receipts. Matching is a reconciliation link
  only and does not post money.
- Phase 4 is shadow data only: it does not switch balance reads or writes to
  the new tables.
- Phase 5/6 is limited to Home and Office cash: all money paths that affect
  those accounts dual-write the legacy and lot representations atomically;
  the Home/Office statement reads the lot ledger. The dashboard and other
  ledgers are not switched in this release. Affected account and Cash Pool
  reconciliation must pass inside each write transaction.
- G1 source-lot movement, G2 matching, G5 payment-linked partial returns, and
  G12 day close are implemented. G3 company-bank accounts and statements, and
  G4 party directories and linked cash-spend statements, are implemented.
  G13 proof attachment and viewing are implemented with append-only metadata.

## 5. Existing `TO_PAY` cash openings

Run a read-only inventory of every custody `OpeningBalance` in `TO_PAY`,
including active, pending, reversed, date, amount, and linked entries. Phase 4
persists that inventory in `CashOpeningReview`; it does not convert a signed
negative opening into a cash lot because lots are strictly positive.

For each active `TO_PAY` row, an Owner must establish which case applies:

1. If it is a payable/shortage rather than physical cash, retain it as an
   explicitly classified opening liability/shortage adjustment with its
   original reference; it does not create spendable cash.
2. If it was intended to represent physical cash on hand, require a physical
   count and proof, then use an Owner-approved append-only correction: reverse
   the old opening and create a correctly directed positive opening lot. Do not
   silently flip direction or backdate it.
3. If its meaning cannot be proven, retain it in an unresolved opening
   reconciliation queue; stop that account's cutover until the Owner resolves
   it. Never guess or create a negative lot.

Reconcile each account's pre-migration signed balance and approved correction
to the new account balance before cutover.

## 6. Backfill, cutover, rollback

1. Back up the database and prove restore on an isolated local/staging copy.
2. Inventory accounts, openings (especially `TO_PAY`), transfers, receipts,
   distributions, entries, reversals, pending approvals, and UTR duplicates.
3. Create one lot per receipt and approved positive opening; create an
   unattributed lot only where cash existence is supported but source is not
   provable. Do not invent vendor, location, user, or proof.
4. Rebuild movements from verified records. A custody transfer is one origin
   lot moving locations, not a new lot. Do not count mirrored `CustodyEntry`
   distribution rows and `CashDistribution` twice. Keep pending distributions
   in transit, not spendable. Preserve pending reversal requests and day-close
   approvals.
5. Dual-write legacy compatibility and new ledger rows in one transaction.
   Reconcile balances per bank account, vendor, cash account, and party on every
   migration batch. Stop on any unexplained difference.
6. Rehearse cutover on a production-data copy. At approved cutover, pause writes,
   capture a final snapshot/watermark, verify all reconciliations, switch reads,
   then resume writes. Never run demo seeds against production.
7. Rollback before new writes: switch reads/writes to the legacy source and
   restore the pre-cutover snapshot if needed. After new writes resume, do not
   drop or overwrite them; pause writes, export/reconcile post-watermark events,
   apply verified compensating entries to the legacy source, then switch back.
   No destructive down migration is permitted without a separately approved,
   proven rollback.

### Phase 5/6 Home and Office deployment sequence

1. Rehearse on a restored, isolated copy and prove the restore before testing.
   Never point these steps at production.
2. Pause writes, apply pending schema migrations, and regenerate the Prisma
   client. Keep all existing closed-day checks enabled.
3. Before enabling dual-write code, run
   `npm run db:backfill:cash-ledger` with `DATABASE_URL` set to the isolated
   copy. This command is a catch-up as well as an initial backfill only while
   every pre-existing `CashMovement` is a deterministic backfill movement.
   It replays the legacy snapshot and catches legacy-only rows added since the
   prior backfill. Do not run it after phase 5 has created live movements; it
   refuses mixed live/backfill state rather than guessing how to merge it.
4. Inspect every `CashLedgerBackfillCheck`. Proceed only when the Home, Office,
   and Cash Pool rows are `MATCHED` with zero difference. A `BLOCKED` `TO_PAY`
   row is unresolved: it has no cash lot and prevents that account from being
   released. Do not force it to zero or reinterpret it as spendable money.
5. Deploy the phase 5 API while writes remain paused. Verify Home/Office and
   Cash Pool legacy-to-shadow reconciliation, then resume writes. Each write
   now records both representations in one transaction; the Home/Office
   statements read the shadow lot projection. The rest of the application
   continues to use its pre-release balance projections.
6. Roll back by pausing writes and restoring the previous application version;
   keep all new tables and rows. Phase 5 dual-writes the legacy records in the
   same transaction, so the prior version can resume from the legacy side.
   Reconcile the retained shadow rows before any later retry. Never drop the
   new tables or reverse an applied migration as a rollback shortcut.

An isolated catch-up rehearsal used a positive Home opening, a legacy-only
outflow added after the initial backfill, and a second run. The resulting Home
legacy and shadow balances matched. A separate synthetic active `TO_PAY`
opening was retained in `CashOpeningReview` and reported `BLOCKED` with no
negative lot. This rehearsal is not a production-data rehearsal or backup
restore test.

Keep the vendor encryption key and hash salt unchanged throughout backup,
restore, migration, and deployment.

### Proof file storage and backup

Proof metadata and SHA-256 digests are stored in the `ProofAttachment` table;
the original files are stored outside the database in the private directory
configured by `PROOF_STORAGE_DIR`. The local default is `apps/api/private-proofs`.
Docker Compose mounts its named `proof_data` volume at `/app/private-proofs`.
The API serves files only through authenticated routes; the directory is never
mounted as public static content. Uploads accept PDF, PNG, and JPEG files up to
10 MiB, verify the file signature as well as the declared MIME type, and use
generated storage keys rather than user-provided filenames.

Back up the proof directory/volume and PostgreSQL database as a coordinated
pair, then verify both are readable before considering the backup valid. For
Docker Compose, a volume archive can be produced with
`docker compose exec -T api tar -C /app -czf - private-proofs > proof-files.tar.gz`;
back up the database separately with `pg_dump` at the same maintenance point.
Restore both from the same backup point. Production or other hosted deployments
must mount durable private storage at `PROOF_STORAGE_DIR` and include it in
their normal encrypted, off-host backup and restore checks; container-local
storage is not a backup.

## 7. Phase boundaries and verification

- Phase 1 audit: confirmed API and UI gaps G1–G14; the failing gap tests live in
  `apps/api/test/two-way-gaps.test.ts`.
- Phase 2 design: this document.
- Phase 3: G6–G11 only (dependent-safe approved reversals, later-date
  non-negative validation, shared closed-day checks, global duplicate UTR
  protection, approval/rejection workflow, and reversal of supported movements).
- Phase 4: lot schema/backfill; legacy remains the general balance source.
- Phase 5/6 first release: Home and Office dual writes, source-lot statements,
  returns, in-transit decisions, and Owner reversal decisions. G1 and G5 are
  tested. G2, G3, G4, G12, and G13 are implemented.
- Later work: remaining API/screens and full ledger cutover; then a restored
  production-copy rehearsal and staging trial. Neither is authorized here.

Use local PostgreSQL for API and migration tests. Add focused tests for partial
and excess receipts, multiple vendors, later-date backdating, closed days,
dependent reversals, partial returns, idempotent retries, competing payouts,
role restrictions, day-close adjustments, and large-ledger pagination. Exercise
the migration on a restored data copy before any real-data rollout. Report all
unrun PostgreSQL concurrency, browser, restore, and staging/trial checks.
