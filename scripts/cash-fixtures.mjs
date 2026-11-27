// Ticket 11 development fixtures for reviewing Dinner cash in the host dashboard.
// Usage: npm run cash:fixtures            (replaces them)
//        npm run cash:fixtures -- --remove
// One DRAFT dinner (never public) "DEV-TICKET-11 cash review", booked at AED 260 and now priced AED 300, with
// bookings marked token_hash 'dev-ticket-11-N' (@fixtures.aabali.test) and these payments and refunds:
//   live-flagged payments (test = false, fixture ziina ids 'dev-ticket-11-…'; no money exists): 2 seats confirmed,
//   2 seats cancelled and refunded, 1 seat cancelled with the refund pending, 1 seat confirmed at AED 300 and paid twice;
//   one test payment (1 seat) and one simulated refund, which the live totals leave out;
//   two expenses (Produce AED 450.50, Venue hire AED 1,200).
// Expected live totals: captured AED 1,900 (5 payments); completed refunds AED 520; expenses AED 1,650.50; balance AED −270.50.
import { readFileSync } from "node:fs";
import { neon } from "@neondatabase/serverless";

const vars = Object.fromEntries(readFileSync(new URL("../.dev.vars", import.meta.url), "utf8")
  .split(/\r?\n/).filter((l) => /^\w+=/.test(l)).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).trim()]));
const sql = neon(vars.DATABASE_URL);
const old = (await sql.query("select id from dinners where venue like 'DEV-TICKET-11%'")).map((r) => r.id);
await sql.query("delete from refunds where booking_id in (select id from bookings where dinner_id = any($1::uuid[]))", [old]);
await sql.query("delete from payments where booking_id in (select id from bookings where dinner_id = any($1::uuid[]))", [old]);
await sql.query("delete from bookings where dinner_id = any($1::uuid[])", [old]);
await sql.query("delete from dinners where id = any($1::uuid[])", [old]); // expenses go with them
if (process.argv.includes("--remove")) { console.log("Removed the Ticket 11 development fixtures."); process.exit(0); }

const [d] = await sql.query(
  `insert into dinners (starts_at, venue, capacity, price_fils, arrival_details, status)
   values ('2027-03-20T19:30:00+04:00', 'DEV-TICKET-11 cash review (fixture, not real money)', 16, 30000, 'Fixture', 'draft') returning id`);
const rows = [
  // [name, seats, unit, status, test, refund, simulated, extra]
  ["Huda Saeed", 2, 26000, "confirmed", false, null, false, false],
  ["Karim Nasser", 2, 26000, "cancelled", false, "completed", false, false],
  ["Lina Haddad", 1, 26000, "cancelled", false, "pending", false, false],
  ["Rami Aziz", 1, 30000, "confirmed", false, null, false, true],
  ["Test Payment", 1, 26000, "confirmed", true, null, false, false],
  ["Sara Malik", 1, 26000, "cancelled", true, "completed", true, false],
];
for (const [i, [name, seats, unit, status, test, refund, simulated, extra]] of rows.entries()) {
  const [b] = await sql.query(
    `insert into bookings (dinner_id, seats, unit_price_fils, status, hold_expires_at, token_hash, booker_name, booker_email, booker_phone,
                           confirmed_at, cancelled_at, cancelled_by)
     values ($1, $2, $3, $4, now(), $5, $6, $7, '+971 50 000 11' || lpad($8::text, 2, '0'), now() - interval '10 days',
             case when $4 = 'cancelled' then now() - interval '2 days' end, case when $4 = 'cancelled' then 'buyer' end) returning id`,
    [d.id, seats, unit, status, `dev-ticket-11-${i}`, name, `guest${i + 1}@fixtures.aabali.test`, i + 1]);
  for (let s = 1; s <= seats; s++)
    await sql.query("insert into booking_guests (booking_id, seat_no, name, diet) values ($1, $2, $3, 'No restriction')", [b.id, s, s === 1 ? name : `${name.split(" ")[0]}’s guest`]);
  const [p] = await sql.query(
    "insert into payments (booking_id, ziina_id, amount_fils, test, status, resolution) values ($1::uuid, $2, $3, $4, 'completed', 'confirmed') returning id",
    [b.id, `dev-ticket-11-${i}`, seats * unit, test]);
  await sql.query("update bookings set confirmed_payment_id = $2 where id = $1", [b.id, p.id]);
  if (extra) await sql.query(
    "insert into payments (booking_id, ziina_id, amount_fils, test, status, resolution, note) values ($1, $2, $3, $4, 'completed', 'refund_needed', 'Booking was already paid by another payment')",
    [b.id, `dev-ticket-11-${i}-extra`, seats * unit, test]);
  if (refund) await sql.query(
    "insert into refunds (booking_id, payment_id, amount_fils, seats_released, status, simulated, completed_at) values ($1, $2, $3, $4, $5, $6, case when $5 = 'completed' then now() end)",
    [b.id, p.id, seats * unit, seats, refund, simulated]);
}
for (const [description, amount] of [["Produce, Al Aweer market", 45050], ["Venue hire", 120000]])
  await sql.query("insert into expenses (dinner_id, description, amount_fils) values ($1, $2, $3)", [d.id, description, amount]);
console.log(`Ticket 11 fixtures: draft dinner ${d.id} (Sat 20 Mar 2027) with 6 bookings and 2 expenses.`);
