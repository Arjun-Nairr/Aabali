// Ticket 06 checks: the host booking list and kitchen data (GET /api/admin/dinners/:id/bookings) against the real
// Worker (wrangler dev) on the dev database. Creates two VERIFY-06 dinners with its own bookings and payments and
// deletes only those afterwards. Usage: npm run verify:bookings
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn, execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { neon } from "@neondatabase/serverless";

const vars = Object.fromEntries(readFileSync(new URL("../.dev.vars", import.meta.url), "utf8")
  .split(/\r?\n/).filter((l) => /^\w+=/.test(l)).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).trim()]));
const sql = neon(vars.DATABASE_URL);

// Stand-in Neon Auth: cookie "fake=host" is the host, "fake=guest" a signed-in non-host.
const auth = createServer((req, res) => {
  const who = /fake=(\w+)/.exec(req.headers.cookie ?? "")?.[1];
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(who ? { user: { id: `verify-${who}`, email: `${who}@example.test` }, session: {} } : null));
}).listen(8790, "127.0.0.1");
const BASE = "http://127.0.0.1:8799";
const worker = spawn("npx", ["wrangler", "dev", "--port", "8799", "--ip", "127.0.0.1",
  "--var", "NEON_AUTH_URL:http://127.0.0.1:8790", "--var", "HOST_USER_IDS:verify-host"], { shell: true, stdio: "ignore" });
const get = async (path, as = "host") => {
  const r = await fetch(BASE + path, { headers: as ? { cookie: `fake=${as}` } : {} });
  return { status: r.status, body: await r.json().catch(() => null) };
};
const dinnerIds = [];

// One booking with its guests and (optionally) its latest payment. Returns the booking id.
async function booking(dinnerId, { status, seats, expires = "now() + interval '15 minutes'", guests = [], payments = [] }) {
  const [b] = await sql.query(
    `insert into bookings (dinner_id, seats, unit_price_fils, status, hold_expires_at, token_hash, booker_name, booker_email)
     values ($1, $2, 26000, $3, ${expires}, 'verify-06', $4, 'verify06@example.test') returning id`,
    [dinnerId, seats, status, guests[0]?.name ?? null]);
  for (const [i, g] of guests.entries())
    await sql.query("insert into booking_guests (booking_id, seat_no, name, allergies, diet, notes) values ($1, $2, $3, $4, $5, $6)",
      [b.id, i + 1, g.name, g.allergies ?? [], g.diet ?? "No restriction", g.notes ?? ""]);
  for (const [i, p] of payments.entries())
    await sql.query(
      `insert into payments (booking_id, amount_fils, test, status, resolution, note, created_at)
       values ($1, $2, true, $3, $4, $5, now() + make_interval(secs => $6))`,
      [b.id, seats * 26000, p.status, p.resolution ?? null, p.note ?? null, i]);
  return b.id;
}

try {
  for (let i = 0; ; i++) {
    try { if ((await fetch(BASE + "/api/dinners")).ok) break; } catch {}
    if (i > 60) throw new Error("wrangler dev did not start");
    await new Promise((r) => setTimeout(r, 1000));
  }
  const [a] = await sql.query("insert into dinners (starts_at, venue, capacity, price_fils, status) values ('2031-06-01T19:30:00+04:00', 'VERIFY-06', 12, 26000, 'published') returning id");
  const [z] = await sql.query("insert into dinners (starts_at, venue, capacity, price_fils, status) values ('2031-06-08T19:30:00+04:00', 'VERIFY-06', 8, 26000, 'published') returning id");
  dinnerIds.push(a.id, z.id);

  const paid = await booking(a.id, { status: "confirmed", seats: 2,
    guests: [{ name: "Ana", allergies: ["Nuts", "Dairy"], diet: "Vegetarian", notes: "Window seat" }, { name: "Ben" }],
    payments: [{ status: "completed", resolution: "confirmed" }] });
  const holding = await booking(a.id, { status: "held", seats: 3, guests: [{ name: "Cara", diet: "Vegan" }], payments: [{ status: "pending" }] });
  const failed = await booking(a.id, { status: "held", seats: 1, payments: [{ status: "failed" }] });
  const late = await booking(a.id, { status: "released", seats: 2, guests: [{ name: "Dev", allergies: ["Shellfish"] }, { name: "Eve" }],
    payments: [{ status: "completed", resolution: "refund_needed", note: "Seats were no longer available when the late payment arrived" }] });
  // Paid twice: confirmed by the first payment, the second needs a refund (it is the older one here, so the latest
  // payment alone would hide it).
  const double = await booking(a.id, { status: "confirmed", seats: 1, guests: [{ name: "Finn", diet: "Halal only" }],
    payments: [{ status: "completed", resolution: "refund_needed", note: "Booking was already paid by another payment" }, { status: "completed", resolution: "confirmed" }] });
  // Refund-needed payments recorded with no note, and with a blank one: the resolution alone must raise the alert.
  const noNote = await booking(a.id, { status: "released", seats: 1, guests: [{ name: "Gia" }],
    payments: [{ status: "completed", resolution: "refund_needed", note: null }] });
  const blankNote = await booking(a.id, { status: "held", seats: 1, expires: "now() - interval '1 minute'",
    payments: [{ status: "completed", resolution: "refund_needed", note: "  " }] });
  const expired = await booking(a.id, { status: "held", seats: 2, expires: "now() - interval '1 minute'", payments: [{ status: "requires_payment_instrument" }] });
  const released = await booking(a.id, { status: "released", seats: 1 });
  const other = await booking(z.id, { status: "confirmed", seats: 4, guests: [{ name: "Gus" }], payments: [{ status: "completed", resolution: "confirmed" }] });

  // 1. Only the host can read the booking list and guest details.
  const path = `/api/admin/dinners/${a.id}/bookings`;
  assert.equal((await get(path, null)).status, 401, "signed out");
  assert.equal((await get(path, "guest")).status, 403, "signed-in non-host");
  assert.equal((await get("/api/admin/dinners/00000000-0000-4000-8000-000000000000/bookings")).status, 404, "unknown dinner");
  assert.equal((await fetch(`${BASE}/admin/`)).status, 200, "the dashboard page itself is static; its data needs the host session");
  console.log("✓ booking list and guest details: 401 signed out, 403 for a non-host, 404 for an unknown dinner");

  // 2. The selected dinner controls the counts and the list.
  const { status, body: A } = await get(path);
  assert.equal(status, 200);
  assert.deepEqual([A.capacity, A.confirmedSeats, A.heldSeats], [12, 3, 4], "confirmed seats 2 + 1, live holds 3 + 1");
  const ids = A.bookings.map((b) => b.id);
  assert.deepEqual(new Set(ids), new Set([paid, holding, failed, late, double, noNote, blankNote]), "confirmed, live holds and refund-needed; no expired or plain released holds");
  assert.ok(!ids.includes(expired) && !ids.includes(released) && !ids.includes(other));
  const { body: Z } = await get(`/api/admin/dinners/${z.id}/bookings`);
  assert.deepEqual([Z.capacity, Z.confirmedSeats, Z.heldSeats, Z.bookings.map((b) => b.id)], [8, 4, 0, [other]], "the other dinner sees only its own");
  console.log("✓ per dinner: confirmed seats of capacity and live holds; the list leaves out expired and released holds and other dinners");

  // 2b. A late payment marked as refunded: no longer needs the host, but stays listed as refunded.
  const lateRow = A.bookings.find((b) => b.id === late);
  const markLate = await fetch(`${BASE}/api/admin/dinners/${a.id}/bookings/${late}/extra-refunded`, { method: "POST",
    headers: { cookie: "fake=host", origin: BASE }, body: JSON.stringify({ payments: lateRow.refundsNeededIds }) });
  const lateDone = (await markLate.json()).bookings.find((b) => b.id === late);
  assert.deepEqual([markLate.status, lateDone.booking, lateDone.payment, lateDone.attention, lateDone.extraRefunded], [200, "released", "refunded", null, 1]);
  const lateFound = (await get(`/api/admin/bookings?ref=${lateDone.reference}`)).body[0];
  assert.deepEqual([lateFound.payment, lateFound.listed], ["refunded", true], "the reference lookup agrees");
  const doubleRow = A.bookings.find((b) => b.id === double);
  const markDouble = await fetch(`${BASE}/api/admin/dinners/${a.id}/bookings/${double}/extra-refunded`, { method: "POST",
    headers: { cookie: "fake=host", origin: BASE }, body: JSON.stringify({ payments: doubleRow.refundsNeededIds }) });
  const doubleDone = (await markDouble.json()).bookings.find((b) => b.id === double);
  assert.deepEqual([doubleDone.booking, doubleDone.payment, doubleDone.attention], ["confirmed", "paid", null], "paid twice: still booked and paid");
  console.log("✓ a late payment marked as refunded stays listed as refunded; a booking paid twice stays confirmed and paid");

  // 2c. Moving or unpublishing a dinner with confirmed bookings needs the host's yes; other edits don't.
  const form = { date: "2031-06-08", time: "19:30", venue: "VERIFY-06", address: "", capacity: 8, price: "260", arrivalDetails: "" };
  const write = async (path, method, body) => { const r = await fetch(BASE + path, { method, headers: { cookie: "fake=host", origin: BASE }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };
  const save = (body) => write(`/api/admin/dinners/${z.id}`, "PUT", body), publish = (body) => write(`/api/admin/dinners/${z.id}/publish`, "POST", body);
  const row = async () => (await sql.query("select starts_at, venue, address, status, price_fils from dinners where id = $1", [z.id]))[0];
  assert.equal((await save({ ...form, price: "270", address: "First address" })).status, 200, "a price change and a first address need no yes");
  const before = await row();
  const moved = await save({ ...form, address: "First address", time: "20:00" });
  assert.deepEqual([moved.status, moved.body.needsConfirm], [409, true]);
  assert.match(moved.body.error, /^This dinner has 1 confirmed booking \(4 seats\)\. You’re changing the date or time\. Guests aren’t told automatically/);
  assert.match((await save({ ...form, address: "Another address" })).body.error, /You’re changing the place\./);
  const hide = await publish({ published: false });
  assert.deepEqual([hide.status, hide.body.needsConfirm], [409, true]);
  assert.match(hide.body.error, /doesn’t cancel these bookings/);
  const small = await save({ ...form, time: "20:00", capacity: 3 });
  assert.ok(small.status === 409 && !small.body.needsConfirm && /Capacity can’t be lower/.test(small.body.error), "a refusal a yes can't fix comes first");
  assert.deepEqual(await row(), before, "nothing was written");
  assert.equal((await save({ ...form, address: "First address", time: "20:00", confirmed: true })).status, 200);
  assert.equal((await publish({ published: false, confirmed: true })).body.status, "draft");
  assert.equal((await publish({ published: true, dinner: { ...form, address: "First address", time: "20:00" } })).status, 200, "publishing again needs no yes");
  console.log("✓ moving or unpublishing a dinner with confirmed bookings is refused until the host says yes, and nothing is written; price, first address and publishing aren't");

  // 3. Booking and payment states are separate; a paid booking that could not be confirmed needs attention.
  const by = Object.fromEntries(A.bookings.map((b) => [b.id, b]));
  assert.deepEqual([by[paid].booking, by[paid].payment, by[paid].attention], ["confirmed", "paid", null]);
  assert.deepEqual([by[holding].booking, by[holding].payment], ["held", "processing"]);
  assert.deepEqual([by[failed].booking, by[failed].payment], ["held", "failed"]);
  assert.deepEqual([by[late].booking, by[late].payment], ["released", "refund_needed"]);
  assert.match(by[late].attention, /^Paid, but not confirmed \(seats were no longer available.*\)\. A refund is needed\.$/);
  assert.deepEqual([by[double].booking, by[double].payment, by[double].refundsNeeded], ["confirmed", "paid_extra_refund", 1], "an older refund-needed payment is not hidden by a newer one");
  assert.equal(by[double].attention, "Booking confirmed. An extra payment was received and needs a refund.");
  assert.deepEqual([by[noNote].booking, by[noNote].payment, by[noNote].attention], ["released", "refund_needed", "Paid, but not confirmed. A refund is needed."], "no note");
  assert.deepEqual([by[blankNote].booking, by[blankNote].payment, by[blankNote].attention], ["expired", "refund_needed", "Paid, but not confirmed. A refund is needed."], "blank note on an expired hold");
  assert.equal(A.bookings.filter((b) => b.attention).length, 4);
  assert.ok(A.bookings.filter((b) => !b.attention).every((b) => b.refundsNeeded === 0));
  console.log("✓ states: booking and payment reported separately; refund alerts follow the recorded resolution (with a note, no note, blank note); a duplicate payment reads as confirmed with an extra payment to refund");

  // 4. One row per seat with name, allergies, dietary preference and notes.
  assert.deepEqual(by[paid].guests, [
    { seat: 1, name: "Ana", allergies: ["Nuts", "Dairy"], diet: "Vegetarian", notes: "Window seat" },
    { seat: 2, name: "Ben", allergies: [], diet: "No restriction", notes: "" }]);
  assert.deepEqual(by[failed].guests, [], "a hold before the guest step has no guest rows yet");
  assert.deepEqual(by[paid].booker, { name: "Ana", email: "verify06@example.test", phone: null });
  assert.ok(!("token_hash" in by[paid]) && !JSON.stringify(A).includes("verify-06"), "the hold token hash is never returned");
  console.log("✓ guests: one row per seat with name, allergies, dietary preference and notes; no hold token data in the response");
} finally {
  for (const id of dinnerIds) {
    await sql.query("delete from payments where booking_id in (select id from bookings where dinner_id = $1)", [id]);
    await sql.query("delete from bookings where dinner_id = $1", [id]);
    await sql.query("delete from dinners where id = $1", [id]);
  }
  const [{ n }] = await sql.query("select count(*)::int as n from dinners where venue = 'VERIFY-06'");
  console.log(n === 0 ? "✓ clean-up: VERIFY-06 dinners, bookings and payments removed" : `! ${n} VERIFY-06 dinners left`);
  auth.close();
  try { execSync(`taskkill /pid ${worker.pid} /T /F`, { stdio: "ignore" }); } catch { worker.kill(); }
}
