// Ticket 08 development fixtures for reviewing cancellation in Manage Booking and the host dashboard.
// Usage: npm run cancel:fixtures -- [--links <file>]   (replaces them; --links writes the private Manage Booking links
//        to a file outside the repo, never to the console)
//        npm run cancel:fixtures -- --remove
// Two DRAFT dinners (not public, so public seat counts never change), bookings marked token_hash 'dev-ticket-08-N':
//   27 Mar 2027: Rana (2 seats, confirmed, can cancel), Sami (1 seat, cancelled, simulated refund pending),
//                Dana (3 seats, cancelled, simulated refund failed), Theo (2 seats, confirmed, stays),
//                Omar (2 seats, cancelled, refund completed, but also paid twice: the extra payment still needs a refund)
//   1 Dec 2026, inside 7 days: Nadia (2 seats, confirmed, cancellation closed)
// The cancelled ones are written directly in the state the cancel endpoint leaves them in (simulated refunds).
import { readFileSync, writeFileSync } from "node:fs";
import { createHmac } from "node:crypto";
import { neon } from "@neondatabase/serverless";

const vars = Object.fromEntries(readFileSync(new URL("../.dev.vars", import.meta.url), "utf8")
  .split(/\r?\n/).filter((l) => /^\w+=/.test(l)).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).trim()]));
const sql = neon(vars.DATABASE_URL);
const OLD = "select id from bookings where token_hash like 'dev-ticket-08-%'";
const oldDinners = (await sql.query(`select distinct dinner_id from bookings where token_hash like 'dev-ticket-08-%'`)).map((r) => r.dinner_id);
await sql.query(`delete from refunds where booking_id in (${OLD})`);
await sql.query(`delete from payments where booking_id in (${OLD})`);
await sql.query(`delete from bookings where dinner_id = any($1::uuid[])`, [oldDinners]);
await sql.query(`delete from dinners where id = any($1::uuid[])`, [oldDinners]);
if (process.argv.includes("--remove")) { console.log("Removed the Ticket 08 development fixtures."); process.exit(0); }

const dinner = async (startsAt) => (await sql.query(
  `insert into dinners (starts_at, venue, address, capacity, price_fils, arrival_details, status)
   values ($1, 'Mishka', 'Mishka, Al Quds Street, Dubai', 24, 26000, 'Ticket 08 development dinner (draft, not public).', 'draft') returning id`, [startsAt]))[0].id;
const march = await dinner("2027-03-27T19:30:00+04:00"), soon = await dinner("2026-12-01T19:30:00+04:00");
const set = [
  [march, "Rana Aziz", 2, null], [march, "Sami Haddad", 1, "pending"], [march, "Dana Farouk", 3, "failed"],
  [march, "Theo Marsh", 2, null], [soon, "Nadia Karim", 2, null], [march, "Omar Saleh", 2, "completed", true],
];
const links = [];
for (const [i, [d, name, seats, refund, paidTwice]] of set.entries()) {
  const [b] = await sql.query(
    `insert into bookings (dinner_id, seats, unit_price_fils, status, hold_expires_at, token_hash, booker_name, booker_email, booker_phone, confirmed_at)
     values ($1, $2, 26000, 'confirmed', now(), $3, $4, $5, '+971 50 000 08' || lpad($6::text, 2, '0'), now() - interval '1 day') returning id`,
    [d, seats, `dev-ticket-08-${i}`, name, `guest${i + 1}@fixtures.aabali.test`, i + 1]);
  for (let s = 1; s <= seats; s++)
    await sql.query("insert into booking_guests (booking_id, seat_no, name, diet) values ($1, $2, $3, 'No restriction')",
      [b.id, s, s === 1 ? name : `${name.split(" ")[0]}’s guest ${s - 1}`]);
  const [p] = await sql.query(
    "insert into payments (booking_id, ziina_id, amount_fils, test, status, resolution) values ($1, $2, $3, true, 'completed', 'confirmed') returning id",
    [b.id, `dev-ticket-08-${i}`, seats * 26000]);
  await sql.query("update bookings set confirmed_payment_id = $2 where id = $1", [b.id, p.id]);
  if (paidTwice)
    await sql.query(
      `insert into payments (booking_id, ziina_id, amount_fils, test, status, resolution, note, created_at)
       values ($1, $2, $3, true, 'completed', 'refund_needed', 'Booking was already paid by another payment', now() - interval '1 day')`,
      [b.id, `dev-ticket-08-${i}-extra`, seats * 26000]);
  if (refund) {
    await sql.query("update bookings set status = 'cancelled', cancelled_at = now() - interval '2 hours', cancelled_by = 'buyer' where id = $1", [b.id]);
    await sql.query(
      `insert into refunds (booking_id, payment_id, amount_fils, seats_released, simulated, status, last_error, provider_id)
       values ($1, $2, $3, $4, true, $5, $6, 'simulated-fixture')`,
      [b.id, p.id, seats * 26000, seats, refund, refund === "failed" ? "Simulated refund failure (test)" : null]);
  }
  links.push(`${name}: /manage#${b.id}.${createHmac("sha256", vars.MANAGE_LINK_SECRET).update(`manage:${b.id}`).digest("base64url")}`);
}
const out = process.argv.includes("--links") ? process.argv[process.argv.indexOf("--links") + 1] : null;
if (out) writeFileSync(out, links.join("\n") + "\n");
console.log(`Ticket 08 fixtures: ${set.length} bookings on two draft dinners (27 Mar 2027, 1 Dec 2026).${out ? " Links written to the file given." : ""}`);
