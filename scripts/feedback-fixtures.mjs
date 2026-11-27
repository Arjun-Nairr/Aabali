// Ticket 10 development fixtures for reviewing post-dinner feedback in the host dashboard and on the survey page.
// Usage: npm run feedback:fixtures            (replaces them)
//        npm run feedback:fixtures -- --remove
//        npm run feedback:fixtures -- --link   (also prints Yousef's private survey link for a local browser check)
// One DRAFT dinner (never public), "DEV-TICKET-10 feedback review", held at 19:30 Dubai yesterday, with bookings marked
// token_hash 'dev-ticket-10-N' (@fixtures.aabali.test):
//   Noor   responded 5, may be quoted           Omar  responded 3, not for quoting
//   Rania  marked as a whole-group no-show      Yousef survey email recorded as sent, no response yet
//   Tariq  cancelled
// Email records are written as fixtures; nothing is sent. Fixture addresses can't receive email.
import { readFileSync } from "node:fs";
import { createHmac } from "node:crypto";
import { neon } from "@neondatabase/serverless";

const vars = Object.fromEntries(readFileSync(new URL("../.dev.vars", import.meta.url), "utf8")
  .split(/\r?\n/).filter((l) => /^\w+=/.test(l)).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).trim()]));
const sql = neon(vars.DATABASE_URL);
const old = (await sql.query("select id from dinners where venue like 'DEV-TICKET-10%'")).map((r) => r.id);
await sql.query("delete from payments where booking_id in (select id from bookings where dinner_id = any($1::uuid[]))", [old]);
await sql.query("delete from bookings where dinner_id = any($1::uuid[])", [old]); // feedback and email records go with them
await sql.query("delete from dinners where id = any($1::uuid[])", [old]);
if (process.argv.includes("--remove")) { console.log("Removed the Ticket 10 development fixtures."); process.exit(0); }

const [d] = await sql.query(
  `insert into dinners (starts_at, venue, capacity, price_fils, arrival_details, status)
   values ((date_trunc('day', now() at time zone 'Asia/Dubai') - interval '1 day' + interval '19 hours 30 minutes') at time zone 'Asia/Dubai',
           'DEV-TICKET-10 feedback review (fixture)', 16, 26000, 'Fixture', 'draft') returning id, starts_at`);
const rows = [
  // [name, status, noShow, feedback [rating, stoodOut, improve, quoteOk] | null, emailSent]
  ["Noor Haddad", "confirmed", false, [5, "The slow-cooked lamb and how the table started talking to each other.", "", true], true],
  ["Omar Farouk", "confirmed", false, [3, "Lovely room.", "The second course arrived a long while after the first.", false], true],
  ["Rania Saleh", "confirmed", true, null, false],
  ["Yousef Amin", "confirmed", false, null, true],
  ["Tariq Mansour", "cancelled", false, null, false],
];
let yousef = null;
for (const [i, [name, status, noShow, fb, emailSent]] of rows.entries()) {
  const [b] = await sql.query(
    `insert into bookings (dinner_id, seats, unit_price_fils, status, hold_expires_at, token_hash, booker_name, booker_email, booker_phone,
                           confirmed_at, cancelled_at, cancelled_by, no_show_at)
     values ($1, 2, 26000, $2, now(), $3, $4, $5, '+971 50 000 10' || lpad($6::text, 2, '0'), now() - interval '12 days',
             case when $2 = 'cancelled' then now() - interval '9 days' end, case when $2 = 'cancelled' then 'buyer' end,
             case when $7 then now() - interval '1 hour' end) returning id`,
    [d.id, status, `dev-ticket-10-${i}`, name, `guest${i + 1}@fixtures.aabali.test`, i + 1, noShow]);
  for (const s of [1, 2])
    await sql.query("insert into booking_guests (booking_id, seat_no, name, diet) values ($1, $2, $3, 'No restriction')", [b.id, s, s === 1 ? name : `${name.split(" ")[0]}’s guest`]);
  const [p] = await sql.query(
    "insert into payments (booking_id, ziina_id, amount_fils, test, status, resolution) values ($1::uuid, $2, 52000, true, 'completed', 'confirmed') returning id",
    [b.id, `dev-ticket-10-${i}`]);
  await sql.query("update bookings set confirmed_payment_id = $2 where id = $1", [b.id, p.id]);
  if (emailSent) await sql.query(
    "insert into email_deliveries (booking_id, kind, status, provider_id, sent_at) values ($1, 'feedback', 'sent', 'fixture', now() - interval '2 hours')", [b.id]);
  if (fb) await sql.query("insert into feedback (booking_id, rating, stood_out, improve, quote_ok) values ($1, $2, $3, $4, $5)", [b.id, ...fb]);
  if (name.startsWith("Yousef")) yousef = b.id;
}
console.log(`Ticket 10 fixtures: draft dinner ${d.id} (held yesterday, ${new Date(d.starts_at).toISOString()}) with 5 bookings.`);
if (process.argv.includes("--link")) {
  const sig = createHmac("sha256", vars.MANAGE_LINK_SECRET).update(`feedback:${yousef}`).digest("base64url");
  console.log(`Yousef's survey: ${(vars.SITE_URL || "http://localhost:8787").replace(/\/$/, "")}/feedback#${yousef}.${sig}`);
}
