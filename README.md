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

## Authentication operations

New users are required to configure an authenticator app on first sign-in. The setup flow displays ten one-time recovery codes; only keyed hashes are stored. Failed password, TOTP, and recovery-code attempts are rate-limited per account and source address, with a 15-minute lock after five failures.

Password reset requests are stored only for active accounts and always return the same acknowledgement. Owners can review pending requests through `GET /api/admin/password-reset-requests` and mark a request handled with `POST /api/admin/password-reset-requests/:id/handled`. This is a manual owner workflow; no reset email is sent.

Apply authentication schema changes with `npm run db:migrate -w apps/api` before a manual API deployment. The Render Docker service applies migrations before startup.

## Deploy to Render

The repository includes a Render Blueprint in [`render.yaml`](./render.yaml). Push the repository to GitHub, then in Render choose **New → Blueprint**, connect this repository and the `main` branch, and apply the Blueprint. It creates a web frontend, private API, and private PostgreSQL database in Singapore. The API runs migrations before starting; the initial-deploy hook creates an Owner account without demo ledger entries.

Render will prompt for `SEED_OWNER_PASSWORD`. Set a unique password of at least 16 characters, save it in a password manager, and remove this environment variable after the first successful deployment. The Owner must enroll an authenticator app on first sign-in.

The Blueprint uses paid plans for the API and PostgreSQL; the private API accepts traffic only from Render's private network, and the free PostgreSQL plan expires. The frontend is on the free web plan and may sleep when idle; upgrade it for always-on use. Keep the generated `VENDOR_ACCOUNT_ENCRYPTION_KEY` and `VENDOR_ACCOUNT_HASH_SALT` unchanged across deploys and backups. Losing either can make stored bank-account data unusable. Do not run the demo seed against production.

After deployment, open the frontend URL shown in Render and verify `/api/health` returns `{"status":"ok",...}`. The UI proxies `/api` over Render's private network, so the browser uses one origin for the app and its secure session cookie; the API itself has no public URL.

### Manual Render Web Services

For a manual deployment with separate public Web Services, create two services connected to this repository:

1. **API service:** use the Node runtime, Root Directory `apps/api`, Build Command `npm install --include=dev && npm run build`, and Start Command `npm run db:migrate && npm start`. In the service's Environment settings, set `DATABASE_URL` to the Supabase Session Pooler URI (port 5432, with `sslmode=require&schema=public`) and configure the required JWT, vendor-account, Owner bootstrap, and `WEB_ORIGIN` variables.
2. **Frontend service:** create a separate **Web Service** using the Docker runtime, Root Directory `apps/web`, and Dockerfile Path `Dockerfile`. Leave Build and Start Commands empty so Render uses the checked-in Dockerfile. In Environment settings, set `API_UPSTREAM` to the API service's public HTTPS origin, for example `https://swift-strips-cash-bank-ledger-app.onrender.com`.

After Render assigns the frontend its own `onrender.com` URL, set the API service's `WEB_ORIGIN` to that exact HTTPS origin and redeploy both services. Open the frontend URL (not the API URL); verify its `/` page loads and `/api/health` returns `{"status":"ok",...}`. The frontend proxy accepts an HTTP or HTTPS `API_UPSTREAM`, while the browser continues to call the same-origin `/api` path. Configure these values in Render's service settings, not in the API's local `.env`. Never commit `.env` files or share database URLs and secret values.