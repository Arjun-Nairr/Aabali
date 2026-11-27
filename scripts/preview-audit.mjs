// Ticket 12: run against the public-preview database before it goes live. Lists development dinners, guest fixtures
// and test payments, and the dinners guests would see. Exits 1 if anything development-only is found.
// Usage: npm run preview:audit                         (the database in DATABASE_URL, i.e. dev: expected to fail)
//        npm run preview:audit -- --db PREVIEW_DATABASE_URL   (another connection string from .dev.vars)
// Read-only.
import { readFileSync } from "node:fs";
import { neon } from "@neondatabase/serverless";

const vars = Object.fromEntries(readFileSync(new URL("../.dev.vars", import.meta.url), "utf8")
  .split(/\r?\n/).filter((l) => /^\w+=/.test(l)).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).trim()]));
const key = process.argv[process.argv.indexOf("--db") + 1] && process.argv.includes("--db") ? process.argv[process.argv.indexOf("--db") + 1] : "DATABASE_URL";
if (!vars[key]) throw new Error(`${key} missing from .dev.vars`);
const sql = neon(vars[key]);
console.log(`Database: ${key} (${new URL(vars[key]).hostname.split(".")[0]})`);

// Markers every development script and fixture in this repo uses.
const DEV_DINNER = `(d.venue ~* '^(DEV-|VERIFY-)|test|fixture' or d.address ~* '^(DEV-|VERIFY-)|test|fixture'
  or d.arrival_details ~* '^(Development data|Fixture|Ticket \\d+ development|DEV-TICKET|VERIFY-)')`;
const DEV_BOOKING = `(b.token_hash ~ '^(fixture-|dev-ticket-|verify-)' or b.booker_email ~* '@(fixtures\\.aabali\\.test|example\\.test)$')`;
const found = await sql.query(`
  select 'development dinner' as kind, d.id::text, d.status || ' · ' || to_char(d.starts_at at time zone 'Asia/Dubai', 'DD Mon YYYY') || ' · ' || d.venue as what
    from dinners d where ${DEV_DINNER}
  union all select 'fixture or test booking', b.id::text, b.status || ' · ' || coalesce(b.booker_email, b.token_hash) from bookings b where ${DEV_BOOKING}
  union all select 'test payment', p.id::text, p.status || ' · AED ' || (p.amount_fils / 100.0)::numeric(12, 2)::text from payments p where p.test
  union all select 'simulated refund', r.id::text, r.status from refunds r where r.simulated
  order by 1, 3`);
const shown = await sql.query(
  `select to_char(starts_at at time zone 'Asia/Dubai', 'Dy DD Mon YYYY HH24:MI') as dubai, venue, capacity, price_fils,
          ${DEV_DINNER.replaceAll("d.", "")} as dev
   from dinners where status = 'published' and starts_at > now() order by starts_at`);

const byKind = Object.groupBy(found, (r) => r.kind);
for (const [kind, rows] of Object.entries(byKind)) {
  console.log(`\n${rows.length} × ${kind}`);
  for (const r of rows.slice(0, 8)) console.log(`  ${r.id.slice(0, 8)}  ${r.what}`);
  if (rows.length > 8) console.log(`  … ${rows.length - 8} more`);
}
console.log(`\nGuests would see ${shown.length} upcoming ${shown.length === 1 ? "dinner" : "dinners"}:`);
for (const d of shown) console.log(`  ${d.dubai} · ${d.venue || "(no venue label)"} · ${d.capacity} seats · AED ${d.price_fils / 100}${d.dev ? "  ← development" : ""}`);
if (found.length) { console.log(`\nNot ready for the preview: ${found.length} development records.`); process.exit(1); }
console.log("\nNo development dinners, fixtures, test payments or simulated refunds.");
