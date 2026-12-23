# MERGE meal signups — Cloudflare Worker + CSV

Replaces the Google Apps Script + Sheet backend. Until the Worker is deployed
and `WORKER_ENDPOINT` is set in `merge-meal-signups.html`, the live page keeps
using the old Apps Script flow unchanged.

## How data is split (privacy)

- **Public** `data/merge-signups.csv` in this repo: `date_iso, first_name,
  meal, allergy, serves, dropoff`. No emails, no last names, no tokens.
  Seeded Dec 23, 2026 from the 60 existing signups (first names only, as the
  old public list already showed). Existing signups have no contact record,
  so they cannot self-cancel by link; an admin edits the CSV for those.
- **Private** Workers KV (`PRIVATE_CONTACTS`): per-date email + SHA-256 hash
  of the manage token. The raw token is only shown once after claiming and
  emailed to the provider. Cancel/swap require that token.
- **Secrets** live only in Cloudflare (`wrangler secret put`), never in code.

## Deploy (Andy, one time, ~10 minutes)

1. Create a free Cloudflare account at https://dash.cloudflare.com/sign-up
2. Create a GitHub fine-grained token: GitHub → Settings → Developer settings
   → Fine-grained tokens → Generate. Repository access: only
   `aspiece/The-Road-Community-Church`. Permissions: Contents = Read and
   write. Nothing else. Copy it once.
3. On a computer with Node.js, in this `merge-worker/` folder:
   ```
   npm install
   npx wrangler login
   npx wrangler kv namespace create PRIVATE_CONTACTS
   ```
   Paste the returned namespace id into `wrangler.toml` (replace
   `REPLACE_WITH_KV_NAMESPACE_ID`), commit that change.
   ```
   npx wrangler secret put GITHUB_TOKEN     # paste the fine-grained token
   npx wrangler secret put MANAGE_SECRET    # any long random string
   npx wrangler deploy
   ```
4. Optional email (confirmation + 3-day/day-before reminders): create a free
   Resend account, verify a sending domain, then:
   ```
   npx wrangler secret put EMAIL_API_KEY
   ```
   and uncomment/set `FROM_EMAIL` in `wrangler.toml`, redeploy.
   Without this, signups still work and the manage link is shown on screen.
5. Optional Turnstile: create a Turnstile widget for theroadcc.com, put the
   site key in the page form and `npx wrangler secret put TURNSTILE_SECRET`.
6. Flip the switch: in `merge-meal-signups.html` set
   `const WORKER_ENDPOINT = "https://merge-meal-signups.<your-subdomain>.workers.dev";`
   (the URL printed by `wrangler deploy`), commit/push. The page then reads
   `data/merge-signups.csv` and posts claims/cancels/swaps to the Worker.
   Test one claim with your own email, then cancel it via the manage link.
7. After a successful test, retire the Apps Script deployment and Sheet.

## API

- `GET /api/health`, `GET /api/signups`
- `POST /api/claim` `{date, first_name, email, meal, allergy, serves, dropoff}`
  → `{ok, manage_url, emailed}`; 409 if the Sunday is taken.
- `POST /api/cancel` `{date, token}`
- `POST /api/swap` `{date, new_date, token}`
- Cron `0 14 * * *` UTC: reminder emails 3 days and 1 day before, deduped in KV.

Claims use GitHub's contents API with the file SHA and retry on conflict, so
two people claiming the same Sunday cannot both succeed; the second gets 409.

<!-- Workers Builds deployment trigger -->
