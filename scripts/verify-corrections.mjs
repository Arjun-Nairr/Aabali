// Ticket 12 correction block: focused checks for the fixes that no other suite covers. Dev database, a stand-in host
// sign-in, nothing emailed and nothing sent to Ziina. Creates one draft VERIFY-12C dinner with two bookings and deletes
// only those afterwards. Usage: npm run verify:corrections
//   1. "Other (add a note)" needs a non-blank note (server); the refusal names the seat and guest.
//   2. The confirmation email states the cancellation deadline (seven days before) and where the address is.
//   3. Host lookup by the reference a guest quotes (AB-…, any case), behind host sign-in; references match the guest's.
//   4. A cancelled booking without a refund record reads clearly in admin (no "null seats").
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { neon } from "@neondatabase/serverless";
import { validateDetails, confirmationEmail } from "../src/worker.js";

const vars = Object.fromEntries(readFileSync(new URL("../.dev.vars", import.meta.url), "utf8")
  .split(/\r?\n/).filter((l) => /^\w+=/.test(l)).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).trim()]));
const sql = neon(vars.DATABASE_URL);
const BASE = "http://127.0.0.1:8762";

// 1 and 2 need no server.
const booker = { name: "Leila", email: "leila@example.test", phone: "+971 50 000 0000" };
const g = (diet, notes = "") => ({ name: "Omar", allergies: [], diet, notes });
assert.match(validateDetails({ booker, guests: [g("No restriction"), g("Other (add a note)", "   ")] }, 2).error, /^Seat 2 \(Omar\): add a note/);
assert.equal(validateDetails({ booker, guests: [g("Other (add a note)", "No raw onion")] }, 1).guests[0].notes, "No raw onion");
console.log("✓ Other diet: a blank or whitespace note is refused, naming the seat and guest; a real note is saved");

const mail = (startsAt, extra = {}) => confirmationEmail({ id: "3e9c303b-0000-4000-8000-000000000000", starts_at: startsAt, venue: "Mishka",
  address: "14 Example Street", seats: 2, unit_price_fils: 25000, booker_name: "Leila", booked_late: false,
  guests: [{ name: "Leila" }, { name: "Omar" }], ...extra }, "http://x/manage#t");
const early = mail("2031-01-30T15:30:00Z");
assert.ok(early.text.includes("Booking reference: AB-3E9C303B"));
assert.ok(early.text.includes("Cancel for a refund: By Thursday 23 January 2031 at 7:30 pm (Dubai time)"), "deadline is seven days before, Dubai time");
assert.ok(early.text.includes("on your private booking page now") && early.text.includes("reminder the day before dinner repeats them"));
assert.ok(!early.text.includes("14 Example Street"), "an early confirmation still doesn't carry the exact address");
assert.ok(mail(new Date(Date.now() + 3 * 864e5).toISOString()).text.includes("Cancel for a refund: Closed"), "inside seven days");
console.log("✓ confirmation email: reference, cancellation deadline (or closed), and where the address and parking are");

// 3 and 4 against a Worker with a stand-in host sign-in.
const auth = createServer((req, res) => {
  const who = /fake=(\w+)/.exec(req.headers.cookie ?? "")?.[1];
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(who ? { user: { id: `verify-${who}`, email: `${who}@example.test` }, session: {} } : null));
}).listen(8761, "127.0.0.1");
const worker = spawn("npx", ["wrangler", "dev", "--port", "8762", "--ip", "127.0.0.1", "--persist-to", ".wrangler/verify-corrections",
  "--var", "PUBLIC_PREVIEW:true", "--var", "ZIINA_API_URL:http://127.0.0.1:9", "--var", "RESEND_API_URL:http://127.0.0.1:9",
  "--var", "NEON_AUTH_URL:http://127.0.0.1:8761", "--var", "HOST_USER_IDS:verify-host"], { shell: true, stdio: "ignore" });
const get = (path, who) => fetch(BASE + path, { headers: who ? { cookie: `fake=${who}` } : {} }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));

let dinnerId;
try {
  for (let i = 0; ; i++) {
    try { if ((await fetch(BASE + "/api/config")).ok) break; } catch {}
    if (i > 60) throw new Error("wrangler dev did not start");
    await new Promise((r) => setTimeout(r, 1000));
  }
  [{ id: dinnerId }] = await sql.query(`insert into dinners (starts_at, venue, address, capacity, price_fils, status)
    values ('2031-03-01T15:30:00Z', 'VERIFY-12C', 'VERIFY-12C address', 10, 25000, 'draft') returning id`);
  const [kept] = await sql.query(`insert into bookings (dinner_id, seats, unit_price_fils, status, hold_expires_at, token_hash, booker_name, confirmed_at)
    values ($1, 2, 25000, 'confirmed', now(), 'verify-12c-1', 'Kept Guest', now()) returning id`, [dinnerId]);
  await sql.query(`insert into booking_guests (booking_id, seat_no, name, diet, notes) values ($1, 1, 'Kept Guest', 'Other (add a note)', 'No raw onion'),
    ($1, 2, 'Second Guest', 'No restriction', '')`, [kept.id]);
  const [gone] = await sql.query(`insert into bookings (dinner_id, seats, unit_price_fils, status, hold_expires_at, token_hash, booker_name, cancelled_at, cancelled_by)
    values ($1, 3, 25000, 'cancelled', now(), 'verify-12c-2', 'Gone Guest', now(), 'buyer') returning id`, [dinnerId]);
  const ref = `AB-${kept.id.slice(0, 8).toUpperCase()}`;

  assert.equal((await get(`/api/admin/bookings?ref=${ref}`)).status, 401, "lookup needs a sign-in");
  assert.equal((await get(`/api/admin/bookings?ref=${ref}`, "stranger")).status, 403, "and a host account");
  for (const q of [ref, ref.toLowerCase(), ref.slice(3), ` ${ref} `]) {
    const r = await get(`/api/admin/bookings?ref=${encodeURIComponent(q)}`, "host");
    assert.equal(r.status, 200, q);
    assert.deepEqual(r.body.map((x) => [x.id, x.reference, x.dinnerId, x.status]), [[kept.id, ref, dinnerId, "confirmed"]], q);
  }
  assert.equal((await get("/api/admin/bookings?ref=AB-12", "host")).status, 400, "a short reference is refused");
  assert.deepEqual((await get("/api/admin/bookings?ref=AB-00000000", "host")).body, [], "an unknown reference finds nothing");
  console.log(`✓ host lookup: ${ref} (any case, with or without AB-) finds the booking and its dinner; sign-in and host account required`);

  // Admin redesign: a lookup says whether the booking is in its dinner's list, by the same rule as the list, so the
  // dashboard never offers to open a booking it can't show. Expired and released holds are found but not listed.
  const [expired] = await sql.query(`insert into bookings (dinner_id, seats, unit_price_fils, status, hold_expires_at, token_hash)
    values ($1, 1, 25000, 'held', now() - interval '1 hour', 'verify-12c-3') returning id`, [dinnerId]);
  const [released] = await sql.query(`insert into bookings (dinner_id, seats, unit_price_fils, status, hold_expires_at, token_hash)
    values ($1, 1, 25000, 'released', now() - interval '1 hour', 'verify-12c-4') returning id`, [dinnerId]);
  // A released hold whose payment arrived late: paid, owed back, and in the list so the host can open it.
  const [latePaid] = await sql.query(`insert into bookings (dinner_id, seats, unit_price_fils, status, hold_expires_at, token_hash, booker_name)
    values ($1, 2, 25000, 'released', now() - interval '1 hour', 'verify-12c-5', 'Late Payer') returning id`, [dinnerId]);
  await sql.query(`insert into payments (booking_id, amount_fils, test, status, resolution, note)
    values ($1, 50000, true, 'completed', 'refund_needed', 'Hold was released before payment')`, [latePaid.id]);
  const rows = (await get(`/api/admin/dinners/${dinnerId}/bookings`, "host")).body.bookings;
  const listed = new Set(rows.map((x) => x.id));
  for (const [b, status, payment] of [[kept, "confirmed", "none"], [gone, "cancelled", "none"], [expired, "expired", "none"],
    [released, "released", "none"], [latePaid, "released", "refund_needed"]]) {
    const [hit] = (await get(`/api/admin/bookings?ref=${b.id.slice(0, 8)}`, "host")).body;
    assert.equal(hit.status, status, b.id);
    assert.equal(hit.payment, payment, `${status}: payment outcome comes from the payments, not the hold`);
    assert.equal(hit.listed, listed.has(b.id), `${status}: listed matches the dinner's booking list`);
    if (hit.listed) assert.equal(hit.payment, rows.find((x) => x.id === b.id).payment, `${status}: lookup and list agree on payment`);
  }
  assert.deepEqual([listed.has(expired.id), listed.has(released.id), listed.has(latePaid.id), listed.has(kept.id)], [false, false, true, true]);
  console.log("✓ host lookup: a released hold paid late reads refund needed and can be opened; an unpaid expired hold reads unpaid and isn't listed");

  const list = (await get(`/api/admin/dinners/${dinnerId}/bookings`, "host")).body.bookings;
  const k = list.find((x) => x.id === kept.id), c = list.find((x) => x.id === gone.id);
  assert.equal(k.reference, ref, "admin shows the same reference the guest is given");
  assert.equal(k.guests[0].notes, "No raw onion");
  assert.equal(c.cancellation.seatsReleased, 3);
  assert.equal(c.cancellation.refund, null);
  assert.ok(c.attention.includes("3 seats released") && c.attention.includes("No refund record") && !c.attention.includes("null"), c.attention);
  console.log("✓ admin: references match the guest's AB-… form; a cancellation with no refund record says so (3 seats released, no “null”)");
} finally {
  if (dinnerId) {
    await sql.query("delete from payments where booking_id in (select id from bookings where dinner_id = $1)", [dinnerId]);
    await sql.query("delete from bookings where dinner_id = $1", [dinnerId]);
    await sql.query("delete from dinners where id = $1", [dinnerId]);
  }
  auth.close();
  worker.kill();
  if (process.platform === "win32") spawn("taskkill", ["/pid", String(worker.pid), "/t", "/f"], { stdio: "ignore" });
}
