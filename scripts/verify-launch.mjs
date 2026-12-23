// Ticket 12 checks, on the dev database with the Worker in public-preview mode (PUBLIC_PREVIEW=true) and a stand-in
// host sign-in. Nothing is emailed and nothing reaches Ziina.
//   1. Save and publish from admin: the Neon record and the next public request, with the save-to-read time.
//   2. The public venue label vs the private exact address and arrival details: public API, pages, holds and payment
//      responses never carry the private fields; the buyer's Manage Booking shows them only while confirmed.
//   3. Public preview: /api/config reports payments off and the server refuses to start a payment (no payment row).
//   4. Relationships across the whole dev database (read-only): guests, payments, refunds, feedback and email records
//      stay attached to the right booking and dinner.
// Creates its own VERIFY-12 dinner and deletes only that afterwards. Usage: npm run verify:launch
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createHmac } from "node:crypto";
import { spawn, execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { neon } from "@neondatabase/serverless";

const vars = Object.fromEntries(readFileSync(new URL("../.dev.vars", import.meta.url), "utf8")
  .split(/\r?\n/).filter((l) => /^\w+=/.test(l)).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).trim()]));
const sql = neon(vars.DATABASE_URL);
const SECRET = "verify-12-link-secret-not-used-anywhere-else";
const BASE = "http://127.0.0.1:8772";
const LABEL = "VERIFY-12 Al Quds", ADDRESS = "VERIFY-12 PRIVATE 14 Example Street, Villa 9", ARRIVAL = "VERIFY-12 PRIVATE parking B2, gate code 0000";

const auth = createServer((req, res) => {
  const who = /fake=(\w+)/.exec(req.headers.cookie ?? "")?.[1];
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(who ? { user: { id: `verify-${who}`, email: `${who}@example.test` }, session: {} } : null));
}).listen(8771, "127.0.0.1");
// ZIINA_TEST=true on purpose: the preview switch alone must keep payments off. ZIINA_API_KEY points nowhere.
const worker = spawn("npx", ["wrangler", "dev", "--port", "8772", "--ip", "127.0.0.1",
  "--var", "PUBLIC_PREVIEW:true", "--var", "ZIINA_TEST:true", "--var", "ZIINA_API_KEY:none", "--var", "ZIINA_API_URL:http://127.0.0.1:9",
  "--var", "RESEND_API_KEY:none", "--var", "HOST_NOTIFY_EMAIL:host@example.test", "--var", "RESEND_API_URL:http://127.0.0.1:9", "--var", `MANAGE_LINK_SECRET:${SECRET}`, "--var", `SITE_URL:${BASE}`,
  "--var", "NEON_AUTH_URL:http://127.0.0.1:8771", "--var", "HOST_USER_IDS:verify-host"], { shell: true, stdio: "ignore" });

const sign = (id) => `${id}.${createHmac("sha256", SECRET).update(`manage:${id}`).digest("base64url")}`;
const call = async (path, { method = "GET", body, headers = {} } = {}) => {
  const r = await fetch(BASE + path, { method, body: body && JSON.stringify(body),
    headers: { "content-type": "application/json", origin: BASE, ...headers } });
  const text = await r.text();
  return { status: r.status, text, body: (() => { try { return JSON.parse(text); } catch { return null; } })() };
};
const host = (path, opts = {}) => call(path, { ...opts, headers: { cookie: "fake=host" } });
const leaks = (text) => text.includes("VERIFY-12 PRIVATE");

let dinnerId;
try {
  for (let i = 0; ; i++) {
    try { if ((await fetch(BASE + "/api/config")).ok) break; } catch {}
    if (i > 60) throw new Error("wrangler dev did not start");
    await new Promise((r) => setTimeout(r, 1000));
  }

  // 1. Save as draft, then edit and publish in one request; time from the publish response to the first public read
  //    that shows the edit.
  const form = { date: "2031-09-06", time: "19:30", venue: LABEL, address: ADDRESS, capacity: 10, price: "260", arrivalDetails: ARRIVAL };
  const created = await host("/api/admin/dinners", { method: "POST", body: form });
  assert.equal(created.status, 201);
  dinnerId = created.body.id;
  assert.deepEqual([created.body.venue, created.body.address, created.body.arrivalDetails, created.body.status], [LABEL, ADDRESS, ARRIVAL, "draft"]);
  assert.ok(!(await call("/api/dinners")).body.some((d) => d.id === dinnerId), "a draft is never public");
  const edited = { ...form, date: "2031-09-13", time: "20:00", capacity: 12, price: "285.50" };
  const t0 = Date.now();
  const pub = await host(`/api/admin/dinners/${dinnerId}/publish`, { method: "POST", body: { published: true, dinner: edited } });
  const tSaved = Date.now();
  assert.equal(pub.status, 200);
  const [row] = await sql.query("select status, starts_at, capacity, price_fils, venue, address, arrival_details from dinners where id = $1", [dinnerId]);
  assert.deepEqual({ ...row, starts_at: row.starts_at.toISOString() },
    { status: "published", starts_at: "2031-09-13T16:00:00.000Z", capacity: 12, price_fils: 28550, venue: LABEL, address: ADDRESS, arrival_details: ARRIVAL });
  const list = await call("/api/dinners");
  const tRead = Date.now();
  const shown = list.body.find((d) => d.id === dinnerId);
  assert.deepEqual(shown && [shown.startsAt, shown.priceFils, shown.capacity, shown.seatsLeft, shown.venue],
    ["2031-09-13T16:00:00.000Z", 28550, 12, 12, LABEL], "the very next public request shows the edit");
  console.log(`✓ save and publish: Neon holds the edited date, price, capacity and status; the next public request shows them (publish ${tSaved - t0} ms, then public read ${tRead - tSaved} ms; no cache in between)`);

  // 2. Public label only, everywhere a guest can look before confirming.
  assert.ok(!leaks(list.text) && !("address" in shown) && !("arrivalDetails" in shown), "public dinner list");
  for (const page of ["/", "/checkout.html", "/api/album", "/home.js", "/checkout.js"]) assert.ok(!leaks((await call(page)).text), page);
  const hold = await call("/api/holds", { method: "POST", body: { dinnerId, seats: 2 } });
  assert.equal(hold.status, 201);
  const ht = { "x-hold-token": hold.body.token };
  const resumed = await call(`/api/holds/${hold.body.id}`, { headers: ht });
  assert.equal(resumed.body.venue, LABEL);
  const guest = (name) => ({ name, allergies: [], diet: "No restriction", notes: "" });
  const details = await call(`/api/holds/${hold.body.id}/details`, { method: "PUT", headers: ht,
    body: { booker: { name: "Vera Verify", email: "vera@example.test", phone: "+971 50 000 0012" }, guests: [guest("Vera Verify"), guest("Vic Verify")] } });
  assert.equal(details.status, 200, details.text);
  for (const r of [hold, resumed, details]) assert.ok(!leaks(r.text), "hold responses carry the label only");

  // 3. Payment is off on the preview: reported to the page and refused by the server, with no payment row.
  assert.deepEqual((await call("/api/config")).body, { payments: false, test: false, preview: true });
  const pay = await call(`/api/holds/${hold.body.id}/pay`, { method: "POST", headers: ht });
  assert.equal(pay.status, 503);
  assert.match(pay.body.error, /Payments aren’t open yet/);
  assert.ok(!leaks(pay.text));
  assert.equal((await sql.query("select count(*)::int n from payments where booking_id = $1", [hold.body.id]))[0].n, 0, "no payment row");
  const status = await call(`/api/holds/${hold.body.id}/payment`, { headers: ht });
  assert.ok(!leaks(status.text));
  console.log("✓ public preview: /api/config says payments are off and the server refuses Pay with 503 (even with Ziina test mode on); no payment record is created");

  // The buyer, once confirmed: Manage Booking shows the exact address and arrival details; after cancelling, not.
  await sql.query("update bookings set status = 'confirmed', confirmed_at = now() where id = $1", [hold.body.id]);
  const mine = await call("/api/manage", { headers: { "x-manage-token": sign(hold.body.id) } });
  assert.deepEqual([mine.status, mine.body.venue, mine.body.address, mine.body.arrivalDetails], [200, LABEL, ADDRESS, ARRIVAL]);
  assert.equal((await call("/api/dinners")).body.find((d) => d.id === dinnerId).seatsLeft, 10, "confirmed seats count");
  const cancelled = await call("/api/manage/cancel", { method: "POST", headers: { "x-manage-token": sign(hold.body.id) } });
  assert.equal(cancelled.body.status, "cancelled", cancelled.text);
  // The original receipt (hold token) now reports the cancellation and its refund, never "No payment was taken".
  const receipt = await call(`/api/holds/${hold.body.id}/payment`, { headers: ht });
  assert.deepEqual([receipt.body.outcome, receipt.body.refund?.status, receipt.body.refund?.amountFils, typeof receipt.body.cancelledAt],
    ["cancelled", "due", 2 * 28550, "string"], receipt.text);
  assert.ok(!leaks(receipt.text), "the receipt shows the label only");
  const after = await call("/api/manage", { headers: { "x-manage-token": sign(hold.body.id) } });
  assert.equal(after.status, 200);
  assert.ok(!leaks(after.text) && !("address" in after.body) && after.body.venue === LABEL, "a cancelled booking shows the label only");
  assert.ok(!leaks((await call("/api/manage", { headers: { "x-manage-token": "bad" } })).text));
  const adminView = await host("/api/admin/dinners");
  assert.equal(adminView.body.find((d) => d.id === dinnerId).address, ADDRESS, "the host sees the address in admin");
  assert.equal((await call("/api/admin/dinners")).status, 401, "admin needs a host sign-in");
  console.log("✓ venue: public pages, the dinner list and hold and payment responses show only the label; Manage Booking shows the exact address and arrival details while confirmed, not after cancelling; the original receipt reports the cancellation and refund; the host sees them in admin");

  // 4. Relationships across the whole dev database (read-only).
  const problems = await sql.query(`
    select 'confirmed or cancelled booking without one guest row per seat' as issue, b.id::text from bookings b
      where b.status in ('confirmed', 'cancelled') and b.seats <> (select count(*) from booking_guests g where g.booking_id = b.id)
    union all select 'guest seat number outside the booking', g.booking_id::text from booking_guests g join bookings b on b.id = g.booking_id
      where g.seat_no not between 1 and b.seats
    union all select 'confirming payment belongs to another booking', b.id::text from bookings b join payments p on p.id = b.confirmed_payment_id
      where p.booking_id <> b.id
    union all select 'confirmed booking without its confirming payment', b.id::text from bookings b
      where b.status = 'confirmed' and b.confirmed_payment_id is null
    union all select 'refund for a payment of another booking', r.booking_id::text from refunds r join payments p on p.id = r.payment_id
      where p.booking_id <> r.booking_id
    union all select 'refund on a booking that is not cancelled (and not an extra payment)', r.booking_id::text from refunds r join bookings b on b.id = r.booking_id
      where b.status <> 'cancelled' and r.payment_id is not distinct from b.confirmed_payment_id
    union all select 'feedback for a booking that is not confirmed', f.booking_id::text from feedback f join bookings b on b.id = f.booking_id
      where b.status <> 'confirmed'
    union all select 'feedback before the dinner started', f.booking_id::text from feedback f join bookings b on b.id = f.booking_id
      join dinners d on d.id = b.dinner_id where f.created_at < d.starts_at
    union all select 'more than one email of a kind for a booking', e.booking_id::text from email_deliveries e
      group by e.booking_id, e.kind having count(*) > 1
    union all select 'guest-email record for a booking that was never confirmed', e.booking_id::text from email_deliveries e
      join bookings b on b.id = e.booking_id where e.kind <> 'host_cancellation' and b.confirmed_at is null`);
  const [counts] = await sql.query(`select (select count(*) from dinners)::int dinners, (select count(*) from bookings)::int bookings,
    (select count(*) from booking_guests)::int guests, (select count(*) from payments)::int payments, (select count(*) from refunds)::int refunds,
    (select count(*) from expenses)::int expenses, (select count(*) from feedback)::int feedback, (select count(*) from email_deliveries)::int emails,
    (select count(*) from menu_items)::int menu_rows`);
  assert.deepEqual(problems, [], JSON.stringify(problems));
  console.log(`✓ relationships: no orphaned or crossed records across ${Object.entries(counts).map(([k, v]) => `${v} ${k.replace("_", " ")}`).join(", ")}`);
  console.log("\nAll Ticket 12 checks passed.");
} finally {
  const ids = (await sql.query("select id from dinners where venue like 'VERIFY-12%'")).map((r) => r.id);
  await sql.query("delete from payments where booking_id in (select id from bookings where dinner_id = any($1::uuid[]))", [ids]);
  await sql.query("delete from bookings where dinner_id = any($1::uuid[])", [ids]);
  await sql.query("delete from menu_items where dinner_id = any($1::uuid[])", [ids]);
  await sql.query("delete from dinners where id = any($1::uuid[])", [ids]);
  const [{ n }] = await sql.query("select count(*)::int as n from dinners where venue like 'VERIFY-12%'");
  console.log(n === 0 ? "Cleaned up the VERIFY-12 records." : `WARNING: ${n} VERIFY-12 dinners left`);
  auth.close();
  try { execSync(`taskkill /pid ${worker.pid} /T /F`, { stdio: "ignore" }); } catch { worker.kill(); }
}
