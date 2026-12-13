# Swift Cash Ledger

<div align="center">
  <img src="./apps/web/public/swift_logo.png" alt="Swift Strips India Private Limited" width="180" />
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

## Importing vendor data

The initial deployment intentionally starts without demo vendors. To populate an empty vendor list, import the approved vendor workbook after verifying its contents:

```bash
npm run db:import:vendors -w apps/api -- --file /path/to/vendor-master.xlsx --dry-run
npm run db:import:vendors -w apps/api -- --file /path/to/vendor-master.xlsx
```

The workbook must contain a `Procure_Company_List` sheet with these headers: `Ledger Name`, `GSTIN`, `PAN / Income Tax No.`, `Mailing Name`, `Address`, `State`, `Pincode`, `Country`, `Place of Supply`, `Bank Name`, `Account Number`, and `IFSC Code`. Run the dry run first and resolve all reported rejects before importing. Account numbers are encrypted when stored; keep the source workbook private and do not run the demo seed against production.

## Authentication operations

New users are required to configure an authenticator app on first sign-in. The setup flow displays ten one-time recovery codes; only keyed hashes are stored. Failed password, TOTP, and recovery-code attempts are rate-limited per account and source address, with a 15-minute lock after five failures.

Password reset requests are stored only for active accounts and always return the same acknowledgement. Owners can review pending requests through `GET /api/admin/password-reset-requests` and mark a request handled with `POST /api/admin/password-reset-requests/:id/handled`. This is a manual owner workflow; no reset email is sent.

Signed-in users can change their own password from the account controls after confirming the current password; new passwords must be 12 to 128 characters. Owners can also issue a generated temporary password to another active user from **Users**. The temporary password is displayed only while the Users page remains open, so share it privately. Password resets do not change the user's authenticator-app enrollment.

Apply authentication schema changes with `npm run db:migrate -w apps/api` before a manual API deployment. The Render Docker service applies migrations before startup.

## Deploy to Render

The repository includes a Render Blueprint in [`render.yaml`](./render.yaml). Push the repository to GitHub, then in Render choose **New → Blueprint**, connect this repository and the `main` branch, and apply the Blueprint. It creates a web frontend, private API, and private PostgreSQL database in Singapore. The API runs migrations before starting; the initial-deploy hook creates an Owner account without demo ledger entries.

Render will prompt for `SEED_OWNER_PASSWORD`. Set a unique password of at least 16 characters, save it in a password manager, and remove this environment variable after the first successful deployment. The Owner must enroll an authenticator app on first sign-in.

The Blueprint uses paid plans for the API and PostgreSQL; the private API accepts traffic only from Render's private network, and the free PostgreSQL plan expires. The frontend is on the free web plan and may sleep when idle; upgrade it for always-on use. Keep the generated `VENDOR_ACCOUNT_ENCRYPTION_KEY` and `VENDOR_ACCOUNT_HASH_SALT` unchanged across deploys and backups. Losing either can make stored bank-account data unusable. Do not run the demo seed against production.

After deployment, open the frontend URL shown in Render and verify `/api/health` returns `{"status":"ok",...}`. The UI proxies `/api` over Render's private network, so the browser uses one origin for the app and its secure session cookie; the API itself has no public URL.

### Single-Service Render Deployment

For one Render Node Web Service hosting both the UI and API, set Root Directory to `.` (the repository root), Build Command to `npm install --include=dev && npm run build`, and Start Command to `npm run db:migrate && npm run start -w apps/api`. The API serves the built React app and `/api` from the same origin. Render's `PORT` is used automatically, and the database remains external.

Set these variables in the Render service's Environment settings:

- `DATABASE_URL`: Supabase Session Pooler URI on port 5432, with `sslmode=require&schema=public`.
- `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`, `VENDOR_ACCOUNT_ENCRYPTION_KEY`, and `VENDOR_ACCOUNT_HASH_SALT`: generate unique secrets and retain them securely across deploys.
- `NODE_ENV=production`.
- `WEB_ORIGIN`: the exact HTTPS URL Render assigns to this Web Service.
- `SEED_OWNER_EMAIL`, `SEED_OWNER_NAME`, and `SEED_OWNER_PASSWORD`: set a unique initial Owner password of at least 16 characters.

Do not set `API_UPSTREAM`; the API is served by this same service. After the first successful deployment, open the Render Shell and run `npm run db:seed:owner -w apps/api` once to create the initial Owner. Then remove `SEED_OWNER_PASSWORD` from Render's environment. The Owner must enroll an authenticator app on first sign-in. Verify that `/` serves the UI and `/api/health` returns `{"status":"ok",...}`. Never commit `.env` files or share database URLs and secret values.