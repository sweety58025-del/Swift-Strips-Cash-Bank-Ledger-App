# Swift Cash Ledger

<div align="center">
  <img src="./swift_logo.png" alt="Swift Strips India Private Limited" width="180" />
</div>

Private cash-and-bank ledger for Swift Strips India Pvt. Ltd.

## Defaults for the initial build

- PostgreSQL with Docker Compose
- GCP VM-compatible deployment, with Docker Compose
- English UI
- Office and Home custody ledgers
- n8n webhook alerts can be configured later
- Existing-balance import is optional
- No vendor login at launch
- Conservative configurable approval thresholds

## Ubuntu or SSH setup

Run from the repository root:

```bash
docker compose up --build
```

Then open `http://localhost:5173`. The API health endpoint is
`http://localhost:3001/health`.

## Local setup

```bash
npm install
npm run dev
```

## Validation

Seed the demo dataset after migration:

```bash
cd apps/api && DATABASE_URL='postgresql://swift:swift@localhost:5432/swift_ledger?schema=public' npm run db:seed
```

```bash
cd apps/api && npm test
```

```bash
cd apps/api && npm run build
```

```bash
cd apps/web && npm run build
```

## Authentication operations

New users are required to configure an authenticator app on first sign-in. The setup flow displays ten one-time recovery codes; only keyed hashes are stored. Failed password, TOTP, and recovery-code attempts are rate-limited per account and source address, with a 15-minute lock after five failures.

Password reset requests are stored only for active accounts and always return the same acknowledgement. Owners can review pending requests through `GET /api/admin/password-reset-requests` and mark a request handled with `POST /api/admin/password-reset-requests/:id/handled`. This is a manual owner workflow; no reset email is sent.

Apply the authentication tables with the normal API migration process before deploying the updated API.