// Ticket 09 development fixtures for reviewing the 24-hour reminder.
// Usage: npm run reminder:fixtures            (replaces them)
//        npm run reminder:fixtures -- --remove
// Two DRAFT dinners (not public, so public seat counts never change), starting 23 hours from now, one confirmed booking
// each, marked token_hash 'dev-ticket-09-N' with @fixtures.aabali.test addresses:
//   Laila: dinner with a venue, arrival and parking (her reminder is due)
//   Majid: dinner with NO venue (his reminder is held and shown under Needs attention)
// Nothing is sent: the dev server runs no scheduled job by itself, and these addresses can't receive email.
// The dinners pass after 23 hours; re-run to refresh them.
import { readFileSync } from "node:fs";
import { neon } from "@neondatabase/serverless";

const vars = Object.fromEntries(readFileSync(new URL("../.dev.vars", import.meta.url), "utf8")
  .split(/\r?\n/).filter((l) => /^\w+=/.test(l)).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).trim()]));
const sql = neon(vars.DATABASE_URL);
const oldDinners = (await sql.query("select distinct dinner_id from bookings where token_hash like 'dev-ticket-09-%'")).map((r) => r.dinner_id);
await sql.query("delete from payments where booking_id in (select id from bookings where token_hash like 'dev-ticket-09-%')");
await sql.query("delete from bookings where dinner_id = any($1::uuid[])", [oldDinners]);
await sql.query("delete from dinners where id = any($1::uuid[])", [oldDinners]);
if (process.argv.includes("--remove")) { console.log("Removed the Ticket 09 development fixtures."); process.exit(0); }

const set = [
  ["Laila Mansour", "Mishka, Al Quds Street, Dubai", "Doors open 15 minutes before. Parking: basement levels B1–B2, free for guests; mention A’abali at the gate."],
  ["Majid Rahimi", "", "Doors open 15 minutes before."],
];
for (const [i, [name, venue, arrival]] of set.entries()) {
  const [d] = await sql.query(
    `insert into dinners (starts_at, venue, address, capacity, price_fils, arrival_details, status)
     values (date_trunc('minute', now()) + interval '23 hours', 'Mishka', $1, 24, 26000, $2, 'draft') returning id`, [venue, arrival]);
  const [b] = await sql.query(
    `insert into bookings (dinner_id, seats, unit_price_fils, status, hold_expires_at, token_hash, booker_name, booker_email, booker_phone, confirmed_at)
     values ($1, 2, 26000, 'confirmed', now(), $2, $3, $4, '+971 50 000 09' || lpad($5::text, 2, '0'), now() - interval '5 days') returning id`,
    [d.id, `dev-ticket-09-${i}`, name, `guest${i + 1}@fixtures.aabali.test`, i + 1]);
  for (const s of [1, 2])
    await sql.query("insert into booking_guests (booking_id, seat_no, name, diet) values ($1, $2, $3, 'No restriction')",
      [b.id, s, s === 1 ? name : `${name.split(" ")[0]}’s guest`]);
  const [p] = await sql.query(
    "insert into payments (booking_id, ziina_id, amount_fils, test, status, resolution) values ($1, $2, 52000, true, 'completed', 'confirmed') returning id",
    [b.id, `dev-ticket-09-${i}`]);
  await sql.query("update bookings set confirmed_payment_id = $2 where id = $1", [b.id, p.id]);
}
console.log("Ticket 09 fixtures: 2 bookings on two draft dinners starting in 23 hours (one with no exact address).");
