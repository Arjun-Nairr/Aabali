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
- `verify:prelaunch` (late payments, seat-hold limits, corrections, automatic delete; needs no port)
- `verify:launch`, `verify:corrections`, `verify:preview` (security headers and the hold rate limit)
- `verify:content`: needs `TEST_DATABASE_URL`, or add `-- --use-dev`.

## Deploy (owner approval required)

`wrangler.jsonc` has two named environments; the top level is local development only.
- **`preview`:** Worker `aabali-preview`, Ziina test mode (test card, no money moves; `PUBLIC_PREVIEW=true` turns booking off), no scheduled job. It shares the development database, so the checks above briefly show on the live preview.
- **`production`:** Worker `aabali`, scheduled job on. The host sends refunds in Ziina and marks them in the dashboard. For paid launch.

Both environments rate-limit seat holds per client address: 5 a minute (`HOLD_LIMITER`). `public/_headers` stops any page being framed by another site.

Steps:
1. Set each secret listed under the environment's `secrets.required`: `npx wrangler secret put <NAME> --env preview`.
2. Run `npm run preflight -- --env preview`. It checks the environment's safety settings and does a dry-run build. If you're logged in to Cloudflare, it also reports missing secrets.
3. Deploy with `npx wrangler deploy --env preview`.

`npm run verify:preview` checks the headers and the hold rate limit locally.

### Launch (real payments, owner approval at each step)
1. Create a separate production database (the checks must never touch the real site), turn on Neon Auth for it, add the final https address to its trusted domains, and put its address in `.dev.vars` as `PRODUCTION_DATABASE_URL`. Never put it in `DATABASE_URL`: the checks write to that one.
2. Create its tables: `npm run db:setup -- --db PRODUCTION_DATABASE_URL`, then the same with `--public-album`, and with `--album` (guest photos are on).
3. Verify the sending domain in Resend and set `EMAIL_FROM` to it. Guests get no email from an unverified domain.
4. Create the host's account, add her user ID to `HOST_USER_IDS`, then remove `/sign-up/email` from `LIMITED_ROUTES` in `src/worker.js`.
5. Set every production secret, run `npm run preflight -- --env production`, deploy, and connect the final domain. `SITE_URL` must match it.
6. Check that the business name on Ziina's payment page is A’abali's, then register the Ziina webhook at `<site>/api/ziina/webhook` with `ZIINA_WEBHOOK_SECRET`.
7. If this database ever took test payments: keep payments off for at least 20 minutes, then run `npm run preview:audit -- --db PRODUCTION_DATABASE_URL` until it is clean. Test bookings would otherwise keep real seats.
8. Add `"ZIINA_LIVE": "true"` to the production vars and deploy. Make one small real booking, cancel it and refund it.

## Notes
- **Payments:** confirmed only by the server reading the payment back from Ziina. The return page, the webhook (`POST /api/ziina/webhook`, signed with `ZIINA_WEBHOOK_SECRET`) and the scheduled job all trigger that read. Payments are off unless `ZIINA_TEST=true` (Ziina test mode) or `ZIINA_LIVE=true` (real money; not set anywhere yet). Setting both turns them off.
- **Guests' details:** in production the scheduled job deletes unfinished bookings after 7 days, and allergies, diets and notes 90 days after the dinner (`deleteOldDetails`, on with `AUTO_DELETE=true`). Private booking links stop showing details 30 days after the dinner.
- **Public preview:** `PUBLIC_PREVIEW=true` turns payments off in checkout and on the server.
- **Guest photos:** photos showing guests or team (`public/photos/`) are not in this repository. They're served only while permission is recorded, and are added to a deployment separately.
