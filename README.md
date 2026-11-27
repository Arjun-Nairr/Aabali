# A’abali Supper Club

Booking site and host dashboard for a supper club in Dubai, hosted around one shared table. Everything runs as one Cloudflare Worker with static assets, on Neon Postgres and Neon Auth.

- `public/`: the homepage, checkout, payment receipt, Manage Booking, feedback pages and host dashboard (`public/admin/`).
- `src/worker.js`: the API. It covers seat holds, Ziina payments and refunds, emails through Resend, private booking links, the host dashboard and the scheduled job.
- `db/schema.sql`: the database schema. It is safe to re-run.
- `scripts/`: setup, fixtures and the `verify:*` checks.

## Run locally
1. Run `npm install` (Node 20 or later).
2. Copy `.dev.vars.example` to `.dev.vars` and fill in the Neon connection string and Auth URL. Never commit `.dev.vars`.
3. Run `npm run db:setup`, adding `-- --seed` for development dinners.
4. Run `npm run dev`, then open http://localhost:8787. The host dashboard is at `/admin/`.
5. To become the host, create an account at `/admin/`, put the user ID it shows into `HOST_USER_IDS` in `.dev.vars`, and restart.

`npm run owner:test` runs the whole flow against local stand-ins for Ziina, Resend and sign-in, with a test inbox at http://127.0.0.1:8800/inbox. Nothing reaches the real services.

## Checks
Each check starts its own Worker and removes only its own records:
- `npm run verify` (dinners and access)
- `verify:holds`, `verify:payments`, `verify:bookings`, `verify:cancel`
- `verify:email`, `verify:reminder`, `verify:cash`, `verify:feedback`
- `verify:launch`, `verify:corrections`
- `verify:content`: needs `TEST_DATABASE_URL`, or add `-- --use-dev`.

## Notes
- **Payments:** confirmed only by the server reading the payment back from Ziina. The return page, the webhook (`POST /api/ziina/webhook`, signed with `ZIINA_WEBHOOK_SECRET`) and the scheduled job all trigger that read. Payments start only with `ZIINA_TEST=true`; live payments are not enabled.
- **Public preview:** `PUBLIC_PREVIEW=true` turns payments off in checkout and on the server.
- **Guest photos:** photos showing guests or team (`public/photos/`) are not in this repository. They're served only while permission is recorded, and are added to a deployment separately.
