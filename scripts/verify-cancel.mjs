// Ticket 08 checks: cancellation by the guest (private Manage Booking link) or the host, seat release, the one refund the
// host then sends in Ziina and marks, and the host and guest emails (to a stand-in for Resend; nothing is really sent).
// The site must never ask Ziina for a refund: any request to the Ziina stand-in fails the run. Runs the real Worker on
// the dev database. Creates its own VERIFY-08 dinners and bookings and deletes only those afterwards. Usage: npm run verify:cancel
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createHmac } from "node:crypto";
import { spawn, execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { neon } from "@neondatabase/serverless";

const vars = Object.fromEntries(readFileSync(new URL("../.dev.vars", import.meta.url), "utf8")
  .split(/\r?\n/).filter((l) => /^\w+=/.test(l)).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).trim()]));
const sql = neon(vars.DATABASE_URL);
const SECRET = "verify-08-link-secret-not-used-anywhere-else";
const BASE = "http://127.0.0.1:8796";
const MARK = "verify-08";

// Stand-ins: Resend (records host emails) and Neon Auth (cookie fake=host signs in the host).
// Resend stand-in: a repeated idempotency key with the same bytes returns the first email's id without delivering
// again (409 if the bytes differ), as Resend does within 24 hours. hostMode "slowLost" accepts the email, waits 4 s,
// then loses the reply (503).
const emails = [], delivered = [], accepted = new Map();
let hostMode = "ok";
const resend = createServer(async (req, res) => {
  let raw = "";
  for await (const c of req) raw += c;
  const key = req.headers["idempotency-key"];
  emails.push({ key, body: JSON.parse(raw), raw });
  res.setHeader("content-type", "application/json");
  const mode = hostMode;
  if (mode === "slowLost") await new Promise((r) => setTimeout(r, 4000));
  const prior = accepted.get(key);
  if (prior) return prior.raw === raw ? res.end(JSON.stringify({ id: prior.id })) : res.writeHead(409).end(JSON.stringify({ name: "invalid_idempotent_request" }));
  const id = `email_${accepted.size + 1}`;
  accepted.set(key, { id, raw });
  delivered.push(key);
  if (mode === "slowLost") return res.writeHead(503).end(JSON.stringify({ name: "service_unavailable" }));
  res.end(JSON.stringify({ id }));
}).listen(8793, "127.0.0.1");
const waitFor = async (check, what) => {
  for (let i = 0; i < 50; i++) { if (await check()) return; await new Promise((r) => setTimeout(r, 200)); }
  throw new Error(`timed out waiting for ${what}`);
};
const hostDelivery = async (id) => (await sql.query(
  "select status, attempts, request_body is not null as stored, last_error from email_deliveries where booking_id = $1 and kind = 'host_cancellation'", [id]))[0];
const auth = createServer((req, res) => {
  const who = /fake=(\w+)/.exec(req.headers.cookie ?? "")?.[1];
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(who ? { user: { id: `verify-${who}`, email: `${who}@example.test` }, session: {} } : null));
}).listen(8794, "127.0.0.1");

// Ziina stand-in: records every request about a refund. (The scheduled job may also re-read older unpaid test payments;
// it gets no usable answer here, so those stay as they are.)
const zRefundCalls = [];
const ziina = createServer((req, res) => {
  if (/refund/.test(req.url)) zRefundCalls.push(`${req.method} ${req.url}`);
  res.writeHead(503, { "content-type": "application/json" }).end("{}");
}).listen(8780, "127.0.0.1");
const WEBHOOK_SECRET = "verify-08-webhook-secret";

let worker = null;
async function startWorker(extra = []) {
  worker = spawn("npx", ["wrangler", "dev", "--port", "8796", "--ip", "127.0.0.1", "--test-scheduled",
    "--var", `MANAGE_LINK_SECRET:${SECRET}`, "--var", `SITE_URL:${BASE}`, "--var", "ZIINA_API_URL:http://127.0.0.1:8780", "--var", "ZIINA_API_KEY:verify-key",
    "--var", "RESEND_API_URL:http://127.0.0.1:8793", "--var", "RESEND_API_KEY:verify-key", "--var", "HOST_NOTIFY_EMAIL:host@example.test",
    "--var", `REFUND_TEST_SCOPE:${MARK}`, "--var", `REMINDER_TEST_SCOPE:${MARK}`, "--var", "NEON_AUTH_URL:http://127.0.0.1:8794", "--var", "HOST_USER_IDS:verify-host", ...extra], { shell: true, stdio: "ignore" });
  for (let i = 0; ; i++) {
    try { if ((await fetch(BASE + "/api/dinners")).ok) return; } catch {}
    if (i > 60) throw new Error("wrangler dev did not start");
    await new Promise((r) => setTimeout(r, 1000));
  }
}
function stopWorker() {
  if (!worker) return;
  try { execSync(`taskkill /pid ${worker.pid} /T /F`, { stdio: "ignore" }); } catch { worker.kill(); }
  worker = null;
}

const sign = (id) => `${id}.${createHmac("sha256", SECRET).update(`manage:${id}`).digest("base64url")}`;
const view = async (token) => {
  const r = await fetch(`${BASE}/api/manage`, { headers: { "x-manage-token": token } });
  return { status: r.status, body: await r.json().catch(() => null) };
};
const cancel = async (token, origin = BASE) => {
  const r = await fetch(`${BASE}/api/manage/cancel`, { method: "POST", headers: { "x-manage-token": token, ...(origin ? { origin } : {}) } });
  return { status: r.status, body: await r.json().catch(() => null) };
};
const hostPost = async (dinnerId, id, act, { who = "host", origin = BASE, body: send } = {}) => {
  const r = await fetch(`${BASE}/api/admin/dinners/${dinnerId}/bookings/${id}/${act}`, { method: "POST", body: send && JSON.stringify(send),
    headers: { ...(who ? { cookie: `fake=${who}` } : {}), ...(origin ? { origin } : {}) } });
  const body = await r.json().catch(() => null);
  return { status: r.status, body, row: body?.bookings?.find((x) => x.id === id) };
};
const state = async (id) => (await sql.query(
  `select b.status, b.updated_at, (select count(*)::int from refunds where booking_id = b.id) as refunds,
          (select status from refunds where booking_id = b.id) as refund, (select amount_fils from refunds where booking_id = b.id) as refund_fils
   from bookings b where b.id = $1`, [id]))[0];
const seatsLeft = async (dinnerId) => (await (await fetch(`${BASE}/api/dinners`)).json()).find((d) => d.id === dinnerId)?.seatsLeft;
const hostView = async (dinnerId) => (await (await fetch(`${BASE}/api/admin/dinners/${dinnerId}/bookings`, { headers: { cookie: "fake=host" } })).json());
const hostEmails = (id) => emails.filter((e) => e.key === `host_cancellation/${id}`);

// Dinner `startsIn` is a Postgres interval from now; bookings are confirmed by a test payment, as settle() leaves them.
async function dinner(startsIn, capacity = 4, status = "published") {
  const [d] = await sql.query(
    `insert into dinners (starts_at, venue, capacity, price_fils, arrival_details, status)
     values (now() + $1::interval, 'VERIFY-08 venue', $2, 26000, 'VERIFY-08 arrival', $3) returning id`, [startsIn, capacity, status]);
  return d.id;
}
async function booking(dinnerId, seats, name, status = "confirmed") {
  const [b] = await sql.query(
    `insert into bookings (dinner_id, seats, unit_price_fils, status, hold_expires_at, token_hash, booker_name, booker_email, booker_phone, confirmed_at)
     values ($1, $2, 26000, $3, now() + interval '15 minutes', $4, $5, 'guest08@example.test', '+971 50 000 0008', case when $3 = 'confirmed' then now() end)
     returning id`, [dinnerId, seats, status, MARK, name]);
  for (let i = 1; i <= seats; i++)
    await sql.query("insert into booking_guests (booking_id, seat_no, name, diet) values ($1, $2, $3, 'No restriction')", [b.id, i, `${name} ${i}`]);
  if (status === "confirmed") {
    const [p] = await sql.query(
      "insert into payments (booking_id, ziina_id, amount_fils, test, status, resolution) values ($1, $2, $3, true, 'completed', 'confirmed') returning id",
      [b.id, `pi_verify08_${b.id}`, seats * 26000]);
    await sql.query("update bookings set confirmed_payment_id = $2 where id = $1", [b.id, p.id]);
  }
  return b.id;
}

try {
  const main = await dinner("30 days");                 // capacity 4
  const a = await booking(main, 2, "Ana");                // will cancel (eligible)
  const c = await booking(main, 1, "Cy");                 // stays confirmed: unrelated booking on the same dinner
  const held = await booking(main, 1, "Hal", "held");     // a live hold, 1 seat
  const late = await booking(await dinner("6 days 23 hours"), 1, "Lou");
  const edgeIn = await booking(await dinner("7 days 2 minutes"), 1, "Ivy");
  const edgeOut = await booking(await dinner("7 days -2 minutes"), 1, "Oto");
  const closing = await booking(await dinner("7 days 1 minute"), 1, "Cal");
  const lostB = await booking(await dinner("40 days"), 1, "Lea");   // host email: reply lost, then retried by the schedule
  const sweepB = await booking(await dinner("40 days"), 1, "Sol");  // host email: uncertain past the retry window
  const mDinner = await dinner("40 days", 6);
  const m1 = await booking(mDinner, 2, "Mia");  // by hand: cancelled by the guest, marked by the host
  const m2 = await booking(mDinner, 1, "Max");  // by hand: the guest email's reply is lost
  const m3 = await booking(mDinner, 1, "Moe");  // an automatic refund Ziina refused before Dec 2026: the host's to send
  const mLateDinner = await dinner("2 days");
  const mLate = await booking(mLateDinner, 2, "Lia"), mHeld = await booking(mLateDinner, 1, "Hob", "held");
  const mPastDinner = await dinner("-1 hour");
  const mPast = await booking(mPastDinner, 1, "Pia");
  const dupDinner = await dinner("40 days");
  const dup = await booking(dupDinner, 2, "Dov");                    // paid twice: also owes a duplicate-payment refund
  await sql.query(
    `insert into payments (booking_id, ziina_id, amount_fils, test, status, resolution, note, created_at)
     values ($1, $2, 52000, true, 'completed', 'refund_needed', 'Booking was already paid by another payment', now() - interval '1 minute')`,
    [dup, `pi_verify08_extra_${dup}`]);
  await sql.query("update dinners set price_fils = 99900 where id = $1", [main]); // refunds use the original charge

  // ---------------- Phase 1: cancelling (no webhook secret configured) ----------------
  await startWorker();

  // 1. Opening the link and the preview change nothing.
  const before = await state(a);
  const p1 = await view(sign(a)), p2 = await view(sign(a));
  assert.equal(p1.status, 200);
  assert.deepEqual(p1.body.cancellation, { eligible: true, cancelBy: p1.body.cancellation.cancelBy, seats: 2, refundFils: 52000, testPolicy: true });
  assert.deepEqual(p2.body, p1.body);
  assert.deepEqual(await state(a), before, "booking untouched, no refund");
  assert.equal(new Date(p1.body.cancellation.cancelBy).getTime(),
    new Date((await sql.query("select starts_at from dinners where id = $1", [main]))[0].starts_at).getTime() - 7 * 864e5, "cutoff is 7 days before dinner");
  console.log("✓ opening the link shows the seats (2) and refund (AED 520, the original charge) before confirming, and changes nothing");

  // 2. Invalid, unrelated and cross-site submissions change nothing.
  const [idA] = sign(a).split("."), [, sigC] = sign(c).split(".");
  for (const [name, token, origin] of [["garbage", "nope", BASE], ["A's id with C's signature", `${idA}.${sigC}`, BASE],
    ["signed, but a hold", sign(held), BASE], ["no such booking", sign("00000000-0000-4000-8000-000000000000"), BASE]]) {
    const r = await cancel(token, origin);
    assert.deepEqual([r.status, r.body], [404, { error: "This booking link isn’t valid." }], name);
  }
  assert.equal((await cancel(sign(a), "https://evil.example")).status, 403, "cross-site");
  assert.equal((await cancel(sign(a), null)).status, 403, "no Origin");
  for (const id of [a, c]) assert.deepEqual(await state(id), { ...(await state(id)), status: "confirmed", refunds: 0 });
  assert.equal((await state(held)).status, "held");
  assert.equal(hostEmails(a).length + hostEmails(c).length, 0);
  console.log("✓ invalid, altered, unrelated and cross-site cancel requests get 404/403 and change nothing");

  // 3. Seven-day rule, checked by the server when the buyer confirms.
  const lateR = await cancel(sign(late));
  assert.equal(lateR.status, 409);
  assert.equal(lateR.body.cancellation.eligible, false);
  assert.deepEqual([(await state(late)).status, (await state(late)).refunds], ["confirmed", 0]);
  assert.equal((await view(sign(edgeIn))).body.cancellation.eligible, true);
  assert.equal((await cancel(sign(edgeIn))).body.status, "cancelled", "7 days and 2 minutes before: allowed");
  assert.equal((await view(sign(edgeOut))).body.cancellation.eligible, false);
  assert.equal((await cancel(sign(edgeOut))).status, 409, "6 days 23 h 58 min before: refused");
  assert.equal((await view(sign(closing))).body.cancellation.eligible, true, "preview says open…");
  await sql.query("update dinners set starts_at = now() + interval '7 days -1 minute' where id = (select dinner_id from bookings where id = $1)", [closing]);
  const closed = await cancel(sign(closing));
  assert.deepEqual([closed.status, closed.body.status], [409, "confirmed"], "…but the cutoff passed before confirming");
  assert.deepEqual([(await state(closing)).status, (await state(closing)).refunds], ["confirmed", 0]);
  assert.equal(hostEmails(late).length + hostEmails(edgeOut).length + hostEmails(closing).length, 0);
  console.log("✓ 7-day rule on the server: 6 days 23 h refused; 7 days + 2 min allowed, 7 days − 2 min refused; a preview that closes before confirming is refused");

  // 4. Accepting releases the seats at once and records one refund, however many times it is submitted.
  assert.equal(await seatsLeft(main), 0, "4 seats: 2 + 1 confirmed, 1 held");
  const many = await Promise.all([...Array(5)].map(() => cancel(sign(a))));
  assert.ok(many.every((r) => r.status === 200 && r.body.status === "cancelled"));
  assert.equal(many.filter((r) => r.body.justCancelled).length, 1, "exactly one submission did the cancelling");
  assert.equal(await seatsLeft(main), 2, "Ana's 2 seats are back on sale immediately");
  const holdR = await fetch(`${BASE}/api/holds`, { method: "POST", headers: { "content-type": "application/json", origin: BASE },
    body: JSON.stringify({ dinnerId: main, seats: 2 }) });
  assert.equal(holdR.status, 201, "and another buyer can hold them");
  const again = await cancel(sign(a));
  assert.deepEqual([again.status, again.body.justCancelled, again.body.cancellation.refund], [200, false, { status: "due", amountFils: 52000, test: true }]);
  assert.deepEqual([(await state(a)).status, (await state(a)).refunds, (await state(a)).refund_fils], ["cancelled", 1, 52000]);
  assert.equal(await seatsLeft(main), 0, "seats were released once: 2 back, now held by the new buyer, never more");
  assert.equal((await view(sign(a))).body.status, "cancelled", "the link still opens, read-only, to follow the refund");
  console.log("✓ 5 concurrent + 1 repeated submissions: one cancellation, one refund of AED 520, 2 seats back on sale at once (held by another buyer straight away)");

  // 5. The host sees who cancelled and the refund state; one host email.
  let H = await hostView(main), hA = H.bookings.find((x) => x.id === a);
  assert.equal(H.confirmedSeats, 1);
  assert.deepEqual([hA.booking, hA.payment, hA.cancellation.by, hA.cancellation.seatsReleased, hA.booker.name], ["cancelled", "refund_due", "buyer", 2, "Ana"]);
  assert.equal(hA.attention, "Cancelled by the guest; 2 seats released. A refund of AED 520 is due. It’s a test booking, so there’s nothing to send in Ziina. Just mark it as refunded.");
  await waitFor(() => hostEmails(a).length > 0, "the host email (sent after the response)");
  await new Promise((r) => setTimeout(r, 1000));
  assert.equal(hostEmails(a).length, 1, "one host email for 6 submissions");
  const mail = hostEmails(a)[0].body;
  assert.deepEqual(mail.to, ["host@example.test"]);
  assert.match(mail.subject, /^Cancellation · AB-[0-9A-F]{8} · AED 520 refund due$/);
  assert.ok(mail.text.includes("Ana cancelled booking") && mail.text.includes("Seats released to sale: 2 seats") && mail.text.includes("Refund due: AED 520 (test payment, no money moves). Press Mark as refunded"));
  console.log("✓ host dashboard: Ana cancelled, 2 seats released, refund due (needs attention); one host email naming who, how many seats and how much");

  // 6. One booking, two refund obligations: the cancellation refund completes, the duplicate payment's stays visible.
  const before6 = (await hostView(dupDinner)).bookings.find((x) => x.id === dup);
  assert.equal(before6.attention, "Booking confirmed. An extra payment was received and needs a refund.");
  const dupR = await cancel(sign(dup));
  assert.deepEqual([dupR.body.status, dupR.body.cancellation.refund.status, dupR.body.cancellation.refund.amountFils], ["cancelled", "due", 52000]);
  const hBoth = (await hostView(dupDinner)).bookings.find((x) => x.id === dup);
  assert.ok(hBoth.attention.includes("is due.") && hBoth.attention.endsWith("An extra payment was received and needs a refund."), "both are shown");
  assert.equal((await hostPost(dupDinner, dup, "refunded")).status, 200);
  const hD = (await hostView(dupDinner)).bookings.find((x) => x.id === dup);
  assert.deepEqual([hD.booking, hD.payment, hD.cancellation.refund.status, hD.refundsNeeded, hD.refundsNeededFils], ["cancelled", "refund_needed", "completed", 1, 52000]);
  assert.equal(hD.attention, "Cancelled by the guest; the cancellation refund is complete. An extra payment was received and needs a refund.");
  assert.equal((await state(dup)).refunds, 1, "one cancellation refund; the duplicate payment keeps its own refund_needed record");
  console.log("✓ a cancelled booking that was also paid twice stays in Needs attention for the extra payment after its cancellation refund completes");
  // 6b. The host marks the extra payment too: host only, only the payments she was shown, once; its own booking only.
  const markExtra = (payments = hD.refundsNeededIds, opts = {}, d = dupDinner, id = dup) => hostPost(d, id, "extra-refunded", { ...opts, body: { payments } });
  const extras = () => sql.query("select id, refunded_at, refunded_by from payments where booking_id = $1 and resolution = 'refund_needed' order by created_at", [dup]);
  assert.equal(hD.refundsNeededTest, true);
  const [confirmedPay] = await sql.query("select id from payments where booking_id = $1 and resolution = 'confirmed'", [dup]);
  assert.deepEqual([(await markExtra(undefined, { who: null })).status, (await markExtra(undefined, { who: "guest" })).status, (await markExtra(undefined, { origin: "https://evil.example" })).status,
    (await markExtra([])).status, (await markExtra(["nope"])).status, (await markExtra(undefined, {}, main)).status, (await markExtra(undefined, {}, main, c)).status,
    (await markExtra([confirmedPay.id])).status], [401, 403, 403, 400, 400, 404, 404, 404]);
  assert.equal((await extras())[0].refunded_at, null, "none of those marked it");
  await sql.query(
    `insert into payments (booking_id, ziina_id, amount_fils, test, status, resolution, note)
     values ($1, $2, 52000, true, 'completed', 'refund_needed', 'Booking was already paid by another payment')`, [dup, `pi_verify08_third_${dup}`]); // arrives after she looked
  const xs = await Promise.all([...Array(4)].map(() => markExtra()));
  const [x1, x2] = await extras();
  assert.deepEqual([xs.every((r) => r.status === 200), x1.refunded_by, !!x1.refunded_at, x2.refunded_at], [true, "host@example.test", true, null], "the newer payment stays owed");
  assert.deepEqual([xs[0].row.payment, xs[0].row.refundsNeeded, xs[0].row.refundsNeededIds, xs[0].row.extraRefunded], ["refund_needed", 1, [x2.id], 1]);
  const last = await markExtra([x2.id]);
  assert.deepEqual([last.row.payment, last.row.attention, last.row.refundsNeeded], ["refunded", null, 0], "nothing owed any more");
  await markExtra();
  assert.deepEqual((await extras())[0], x1, "a repeat changes nothing");
  console.log("✓ mark a late or extra payment as refunded: host only; needs the payments shown; another booking's or a confirming payment is refused; 4 clicks mark it once; a payment that arrives meanwhile stays owed");

  // 7. Host email: the reply is lost; the scheduled job retries it with the same request, with no second guest submission.
  hostMode = "slowLost";
  const t0 = Date.now(), lR = await cancel(sign(lostB)), took = Date.now() - t0;
  assert.deepEqual([lR.status, lR.body.justCancelled, lR.body.cancellation.refund.status], [200, true, "due"]);
  assert.ok(took < 3000, `the cancellation answered in ${took} ms, without waiting for the 4-second email`);
  await waitFor(async () => (await hostDelivery(lostB))?.last_error, "the lost reply to be recorded");
  hostMode = "ok";
  assert.deepEqual(await hostDelivery(lostB), { status: "sending", attempts: 1, stored: true, last_error: "503: service_unavailable" });
  await fetch(`${BASE}/cdn-cgi/handler/scheduled`);
  assert.equal(hostEmails(lostB).length, 1, "no retry within 2 minutes of the last attempt");
  await sql.query("update email_deliveries set updated_at = now() - interval '3 minutes' where booking_id = $1", [lostB]);
  await fetch(`${BASE}/cdn-cgi/handler/scheduled`);
  const [l1, l2] = hostEmails(lostB);
  assert.equal(hostEmails(lostB).length, 2, "the schedule retried once");
  assert.deepEqual([l2.key, l2.raw], [l1.key, l1.raw], "same idempotency key and the exact same request");
  assert.equal(delivered.filter((k) => k === l1.key).length, 1, "the provider delivered it once");
  assert.deepEqual(await hostDelivery(lostB), { status: "sent", attempts: 2, stored: false, last_error: null }, "stored request cleared");
  await fetch(`${BASE}/cdn-cgi/handler/scheduled`);
  assert.equal(hostEmails(lostB).length, 2, "nothing more once sent");
  // Retries end: an answer still unknown past the 23-hour window closes as failed and the stored request is cleared.
  hostMode = "slowLost";
  await cancel(sign(sweepB));
  await waitFor(async () => (await hostDelivery(sweepB))?.last_error, "the second lost reply");
  hostMode = "ok";
  await sql.query("update email_deliveries set created_at = now() - interval '24 hours', updated_at = now() - interval '24 hours' where booking_id = $1", [sweepB]);
  await fetch(`${BASE}/cdn-cgi/handler/scheduled`);
  assert.deepEqual(await hostDelivery(sweepB), { status: "failed", attempts: 60, stored: false, last_error: "Delivery could not be confirmed. Review in Resend." });
  assert.equal(hostEmails(sweepB).length, 1, "not retried after the window");
  console.log(`✓ host email: the cancellation answered in ${took} ms without waiting; a lost reply is retried by the schedule (no second guest submission) with the same key and request, delivered once, and the stored request cleared; past 23 h it closes as failed`);
  // Ticket 03: with no signing secret configured, every webhook is refused, signed or not.
  const signedHook = (body, secret = WEBHOOK_SECRET) => fetch(`${BASE}/api/ziina/webhook`, { method: "POST", body,
    headers: { "content-type": "application/json", ...(secret ? { "x-hmac-signature": createHmac("sha256", secret).update(body).digest("hex") } : {}) } });
  const anyHook = JSON.stringify({ event: "refund.status.updated", data: { id: "x" } });
  assert.deepEqual([(await signedHook(anyHook)).status, (await signedHook(anyHook, null)).status], [503, 503]);
  stopWorker();

  // ---------------- Phase 2: the host sends the refund and marks it ----------------
  const guestEmails = (id) => emails.filter((e) => e.key === `refund_sent/${id}`);
  const refundRow = async (id) => (await sql.query("select id, status, amount_fils, marked_by from refunds where booking_id = $1", [id]))[0];
  await startWorker(["--var", `ZIINA_WEBHOOK_SECRET:${WEBHOOK_SECRET}`]);
  const mLeft = await seatsLeft(mDinner);
  await Promise.all([...Array(5)].map(() => cancel(sign(m1))));
  const m1Again = await cancel(sign(m1));
  const rowId = (await refundRow(m1)).id;
  assert.equal((await signedHook(anyHook, null)).status, 401);
  assert.equal((await signedHook(JSON.stringify({ event: "refund.status.updated", data: { id: rowId, status: "completed" } }))).status, 200, "accepted and ignored");
  await fetch(`${BASE}/cdn-cgi/handler/scheduled`);
  const m1Row = await refundRow(m1);
  assert.deepEqual([m1Row.status, m1Row.amount_fils, m1Row.marked_by], ["pending", 52000, null], "waits for the host");
  assert.deepEqual(m1Again.body.cancellation.refund, { status: "due", amountFils: 52000, test: true });
  assert.equal(await seatsLeft(mDinner), mLeft + 2);
  const m1Host = (await hostView(mDinner)).bookings.find((x) => x.id === m1);
  assert.deepEqual([m1Host.booking, m1Host.payment, m1Host.cancellation.refund.status], ["cancelled", "refund_due", "due"]);
  assert.equal(m1Host.attention, "Cancelled by the guest; 2 seats released. A refund of AED 520 is due. It’s a test booking, so there’s nothing to send in Ziina. Just mark it as refunded.");
  const found = await (await fetch(`${BASE}/api/admin/bookings?ref=${m1Host.reference}`, { headers: { cookie: "fake=host" } })).json();
  assert.equal(found[0].payment, "refund_due", "the reference lookup says the same");
  await waitFor(() => hostEmails(m1).length > 0, "Mia's host email");
  assert.ok(hostEmails(m1)[0].body.text.includes("Refund due: AED 520 (test payment, no money moves). Press Mark as refunded"));
  assert.match(hostEmails(m1)[0].body.subject, /AED 520 refund due$/);
  assert.equal(guestEmails(m1).length, 0, "the guest isn't told it was sent");
  console.log("✓ by hand: cancelling (6 submissions), a webhook and the scheduled job leave one refund due and tell the guest nothing was sent; it needs the host, whose email says AED 520 is due");

  // Marking: host only, once, one guest email.
  assert.deepEqual([(await hostPost(mDinner, m1, "refunded", { who: null })).status, (await hostPost(mDinner, m1, "refunded", { who: "guest" })).status,
    (await hostPost(mDinner, m1, "refunded", { origin: "https://evil.example" })).status, (await hostPost(mLateDinner, m1, "refunded")).status,
    (await hostPost(mDinner, m2, "refunded")).status], [401, 403, 403, 404, 404]);
  assert.equal((await refundRow(m1)).status, "pending");
  const marks = await Promise.all([...Array(5)].map(() => hostPost(mDinner, m1, "refunded")));
  const [first] = await sql.query("select status, completed_at, marked_by from refunds where booking_id = $1", [m1]);
  assert.deepEqual([first.status, first.marked_by], ["completed", "host@example.test"]);
  const markAgain = await hostPost(mDinner, m1, "refunded");
  assert.ok([...marks, markAgain].every((r) => r.status === 200 && r.row.payment === "refunded" && r.row.attention === null));
  assert.deepEqual((await sql.query("select status, completed_at, marked_by from refunds where booking_id = $1", [m1]))[0], first, "marked once");
  await waitFor(() => guestEmails(m1).length > 0, "Mia's refund email");
  await fetch(`${BASE}/cdn-cgi/handler/scheduled`);
  assert.equal(guestEmails(m1).length, 1, "one guest email for 6 clicks and a scheduled run");
  assert.equal((await hostView(mDinner)).bookings.find((x) => x.id === m1).cancellation.refund.email, "sent", "the host sees the email went out");
  assert.deepEqual(guestEmails(m1)[0].body.to, ["guest08@example.test"]);
  for (const part of [guestEmails(m1)[0].body.text, guestEmails(m1)[0].body.html])
    assert.ok(part.includes("our refund has been marked as sent. This was a practice booking, so no money moves.") && !part.includes("Your bank"), "a test payment says so");
  assert.ok(guestEmails(m1)[0].body.subject.startsWith("Practice booking: ") && guestEmails(m1)[0].body.text.includes("Refund: AED 520"));
  assert.equal((await view(sign(m1))).body.cancellation.refund.status, "completed");
  // A lost reply is retried by the schedule with the same request, and delivered once. This one is a live payment.
  await sql.query("update payments set test = false where booking_id = $1", [m2]);
  await cancel(sign(m2));
  assert.ok((await hostView(mDinner)).bookings.find((x) => x.id === m2).attention.endsWith("Send it in Ziina, then mark it as refunded."), "a live refund is sent in Ziina");
  await waitFor(async () => (await hostDelivery(m2))?.status === "sent", "Max's host email");
  hostMode = "slowLost";
  await hostPost(mDinner, m2, "refunded");
  await waitFor(async () => (await sql.query("select last_error from email_deliveries where booking_id = $1 and kind = 'refund_sent'", [m2]))[0]?.last_error, "the lost refund email reply");
  hostMode = "ok";
  assert.equal((await hostView(mDinner)).bookings.find((x) => x.id === m2).cancellation.refund.email, "sending", "and sees when it isn't confirmed");
  await sql.query("update email_deliveries set updated_at = now() - interval '3 minutes' where booking_id = $1", [m2]);
  await fetch(`${BASE}/cdn-cgi/handler/scheduled`);
  assert.deepEqual([guestEmails(m2).length, new Set(guestEmails(m2).map((e) => e.raw)).size, delivered.filter((k) => k === `refund_sent/${m2}`).length], [2, 1, 1]);
  assert.ok(guestEmails(m2)[0].body.text.includes("Your refund has been sent. Your bank may take 5–7 business days to show it.")
    && !/test/i.test(guestEmails(m2)[0].body.text + guestEmails(m2)[0].body.subject), "a live one doesn't mention a test");
  console.log("✓ mark as refunded: signed out 401, non-host and cross-site 403, another dinner or no refund 404; 6 clicks make one change (time and host recorded) and one guest email; a lost email reply is retried once and delivered once");

  // The host cancels for a guest inside the 7 days, until dinner starts.
  assert.equal((await cancel(sign(mLate))).status, 409, "the guest can't, 2 days before");
  assert.deepEqual([(await hostPost(mLateDinner, mLate, "cancel", { who: null })).status, (await hostPost(mLateDinner, mLate, "cancel", { who: "guest" })).status,
    (await hostPost(mLateDinner, mLate, "cancel", { origin: null })).status, (await hostPost(mDinner, mLate, "cancel")).status,
    (await hostPost(mLateDinner, mHeld, "cancel")).status], [401, 403, 403, 404, 409]);
  assert.equal((await state(mLate)).status, "confirmed");
  const lateLeft = await seatsLeft(mLateDinner);
  const hc = [...await Promise.all([...Array(4)].map(() => hostPost(mLateDinner, mLate, "cancel"))), await hostPost(mLateDinner, mLate, "cancel")];
  assert.ok(hc.every((r) => r.status === 200 && r.row.booking === "cancelled" && r.row.payment === "refund_due" && r.row.cancellation.by === "host"));
  assert.match(hc[0].row.attention, /^Cancelled by the host; 2 seats released\. A refund of AED 520 is due\./);
  assert.deepEqual([(await state(mLate)).refunds, await seatsLeft(mLateDinner)], [1, lateLeft + 2]);
  await waitFor(() => hostEmails(mLate).length > 0, "Lia's host email");
  assert.equal(hostEmails(mLate).length, 1);
  assert.match(hostEmails(mLate)[0].body.text, /^Booking AB-[0-9A-F]{8} for Lia was cancelled in the host dashboard\./);
  const past = await hostPost(mPastDinner, mPast, "cancel");
  assert.deepEqual([past.status, (await state(mPast)).status, (await state(mPast)).refunds], [409, "confirmed", 0], "not once dinner has started");
  console.log("✓ host cancel: works 2 days before dinner when the guest's own link refuses; 5 clicks make one cancellation, one refund due, 2 seats back; recorded as cancelled by the host; host only; refused for holds and once dinner has started");
  // A refund row the old automatic job left as failed is simply due.
  await cancel(sign(m3));
  await sql.query("update refunds set status = 'failed', attempts = 1, last_error = 'Ziina 400: TRANSACTION_NOT_FOUND' where booking_id = $1", [m3]);
  await fetch(`${BASE}/cdn-cgi/handler/scheduled`);
  const old = (await hostView(mDinner)).bookings.find((x) => x.id === m3);
  assert.deepEqual([old.payment, (await view(sign(m3))).body.cancellation.refund.status], ["refund_due", "due"]);
  assert.ok(!/fail/i.test(old.attention), old.attention);
  assert.equal((await hostPost(mDinner, m3, "refunded")).row.payment, "refunded");
  assert.deepEqual(zRefundCalls, [], "the site never asked Ziina about a refund");
  console.log("✓ an old automatic refund that failed reads as due and can be marked; Ziina got no refund request in the whole run");
  console.log("\nAll Ticket 08 checks passed.");
} finally {
  stopWorker(); ziina.close();
  const ids = (await sql.query("select distinct dinner_id from bookings where token_hash = $1", [MARK])).map((r) => r.dinner_id);
  await sql.query("delete from refunds where booking_id in (select id from bookings where dinner_id = any($1::uuid[]))", [ids]);
  await sql.query("delete from payments where booking_id in (select id from bookings where dinner_id = any($1::uuid[]))", [ids]);
  await sql.query("delete from bookings where dinner_id = any($1::uuid[])", [ids]); // includes the hold taken in check 4
  await sql.query("delete from dinners where id = any($1::uuid[]) or venue = 'VERIFY-08 venue'", [ids]);
  const [{ n }] = await sql.query("select count(*)::int as n from dinners where venue = 'VERIFY-08 venue'");
  console.log(n === 0 ? "Cleanup: VERIFY-08 dinners, bookings, payments, refunds and email records removed." : `! ${n} VERIFY-08 dinners left`);
  resend.close(); auth.close();
}
