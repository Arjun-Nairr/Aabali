// Ticket 07: one real confirmation through Resend for a dedicated development booking.
// Usage: npm run email:test -- --to <the Resend account's inbox>
// Creates (once) a draft dinner and a confirmed booking marked token_hash 'dev-ticket-07' with a test payment that
// stands in for a verified Ziina payment, then runs the Worker's scheduled job twice (the second run is the repeat
// trigger) and reads the outcome back from Neon and Resend. The address and API key are never printed in full.
// Draft dinner: not public, so public seat counts are unchanged. Remove with --remove.
import { spawn, execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { neon } from "@neondatabase/serverless";

const vars = Object.fromEntries(readFileSync(new URL("../.dev.vars", import.meta.url), "utf8")
  .split(/\r?\n/).filter((l) => /^\w+=/.test(l)).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).trim()]));
const sql = neon(vars.DATABASE_URL);
const MARK = "dev-ticket-07";
const mask = (e) => e.replace(/^(.).*(@.*)$/, "$1•••$2");
const arg = (name) => process.argv[process.argv.indexOf(name) + 1];

if (process.argv.includes("--remove")) {
  const ids = (await sql.query("select id, dinner_id from bookings where token_hash = $1", [MARK]));
  await sql.query("delete from payments where booking_id = any($1::uuid[])", [ids.map((b) => b.id)]);
  await sql.query("delete from bookings where token_hash = $1", [MARK]);
  await sql.query("delete from dinners where id = any($1::uuid[])", [[...new Set(ids.map((b) => b.dinner_id))]]);
  console.log(`Removed ${ids.length} Ticket 07 development booking(s) and their dinner.`);
  process.exit(0);
}
const to = process.argv.includes("--to") ? arg("--to") : null;
if (!to || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) throw new Error("Pass --to <inbox>");

let [b] = await sql.query("select id from bookings where token_hash = $1", [MARK]);
// Re-running with another --to retargets the same booking; a refused delivery is retried by the next scheduled run.
if (b) await sql.query("update bookings set booker_email = $2 where id = $1", [b.id, to]);
if (!b) {
  const [d] = await sql.query(
    `insert into dinners (starts_at, venue, address, capacity, price_fils, arrival_details, status)
     values ('2027-02-27T19:30:00+04:00', 'Mishka', 'Mishka, Al Quds Street, Dubai', 24, 26000,
             'Ticket 07 development booking (draft dinner, not public). Arrival details are not final.', 'draft') returning id`);
  [b] = await sql.query(
    `insert into bookings (dinner_id, seats, unit_price_fils, status, hold_expires_at, token_hash, booker_name, booker_email, booker_phone, confirmed_at)
     values ($1, 2, 26000, 'confirmed', now(), $2, 'Test Booker', $3, '+971 50 000 0007', now()) returning id`, [d.id, MARK, to]);
  await sql.query(
    `insert into booking_guests (booking_id, seat_no, name, allergies, diet, notes) values
       ($1, 1, 'Test Booker', '{Nuts}', 'Vegetarian', 'Development booking for Ticket 07'), ($1, 2, 'Test Guest', '{}', 'No restriction', '')`, [b.id]);
  const [p] = await sql.query(
    "insert into payments (booking_id, ziina_id, amount_fils, test, status, resolution) values ($1, $2, 52000, true, 'completed', 'confirmed') returning id",
    [b.id, MARK]);
  await sql.query("update bookings set confirmed_payment_id = $2 where id = $1", [b.id, p.id]);
  console.log(`Created development booking AB-${b.id.slice(0, 8).toUpperCase()} for ${mask(to)} on a draft dinner.`);
}

const BASE = "http://127.0.0.1:8797";
const worker = spawn("npx", ["wrangler", "dev", "--port", "8797", "--ip", "127.0.0.1", "--test-scheduled",
  "--var", `CONFIRMATION_TEST_SCOPE:${MARK}`], { shell: true, stdio: "ignore" });
try {
  for (let i = 0; ; i++) {
    try { if ((await fetch(BASE + "/api/dinners")).ok) break; } catch {}
    if (i > 60) throw new Error("wrangler dev did not start");
    await new Promise((r) => setTimeout(r, 1000));
  }
  const read = async () => (await sql.query("select status, attempts, provider_id, last_error, sent_at from email_deliveries where booking_id = $1", [b.id]))[0];
  await fetch(`${BASE}/cdn-cgi/handler/scheduled`);
  const first = await read();
  console.log("After trigger 1:", JSON.stringify(first));
  await fetch(`${BASE}/cdn-cgi/handler/scheduled`);
  const second = await read();
  console.log("After trigger 2 (repeat):", JSON.stringify(second));
  if (first?.provider_id) {
    await new Promise((r) => setTimeout(r, 4000));
    const r = await fetch(`https://api.resend.com/emails/${first.provider_id}`, { headers: { authorization: `Bearer ${vars.RESEND_API_KEY}` } });
    const e = await r.json();
    if (!r.ok) console.log(`Resend: accepted as ${first.provider_id}; status not readable with this key (${e.name}). Check the inbox or the Resend dashboard.`);
    else
    console.log("Resend:", JSON.stringify({ id: e.id, to: (e.to ?? []).map(mask), from: e.from, subject: e.subject, created_at: e.created_at, last_event: e.last_event }));
  }
} finally {
  try { execSync(`taskkill /pid ${worker.pid} /T /F`, { stdio: "ignore" }); } catch { worker.kill(); }
}
