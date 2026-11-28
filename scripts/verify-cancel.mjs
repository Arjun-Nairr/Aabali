// Ticket 08 checks: guest cancellation through the private Manage Booking link, seat release, one simulated refund,
// and the host notice (dashboard API and host email to a stand-in for Resend; nothing is really sent). Runs the real
// Worker three times, once per simulated refund outcome (pending, completed, failed), on the dev database. Creates its
// own VERIFY-08 dinners and bookings and deletes only those afterwards. Usage: npm run verify:cancel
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

// Ticket 03: Ziina refund stand-in (POST /refund, GET /refund/:id, fields as docs.ziina.com). A refund is stored under the
// client-generated id it was created with. zMode: "ok" | "lost" (create it, then lose the reply) | "refuse" (400).
const zRefunds = new Map(), zCreates = [];
let zMode = "ok", zStatus = "pending";
const ziina = createServer(async (req, res) => {
  let raw = "";
  for await (const c of req) raw += c;
  res.setHeader("content-type", "application/json");
  if (req.headers.authorization !== "Bearer verify-key") return res.writeHead(401).end("{}");
  if (req.method === "POST" && req.url === "/refund") {
    const body = JSON.parse(raw);
    zCreates.push(body);
    if (zMode === "refuse") return res.writeHead(400).end(JSON.stringify({ code: "INSUFFICIENT_BALANCE", message: "Not enough balance" }));
    if (zMode === "dropped") return res.writeHead(503).end("{}"); // no answer, and nothing was created
    // "otherId": Ziina keeps the refund under an id of its own instead of ours.
    const id = zMode === "otherId" ? `zr_${zRefunds.size + 1}` : body.id;
    const r = zRefunds.get(id) ?? { id, payment_intent_id: body.payment_intent_id, amount: body.amount,
      currency_code: body.currency_code, status: zStatus, created_at: String(Date.now()), error: null };
    zRefunds.set(id, r);
    if (zMode === "lost") return res.writeHead(503).end("{}");
    return res.end(JSON.stringify(r));
  }
  const r = req.method === "GET" && zRefunds.get(decodeURIComponent(req.url.replace("/refund/", "")));
  if (r) return res.end(JSON.stringify(r));
  res.writeHead(400).end(JSON.stringify({ code: "REFUND_NOT_FOUND", message: "We are unable to find this refund." }));
}).listen(8780, "127.0.0.1");

let worker = null;
async function startWorker(outcome, extra = ["--var", "ZIINA_REFUNDS:false"]) {
  worker = spawn("npx", ["wrangler", "dev", "--port", "8796", "--ip", "127.0.0.1", "--test-scheduled",
    "--var", `MANAGE_LINK_SECRET:${SECRET}`, "--var", `SITE_URL:${BASE}`, "--var", `SIMULATED_REFUND_OUTCOME:${outcome}`,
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
  const y = await booking(await dinner("40 days"), 3, "Yan");
  const f = await booking(await dinner("40 days"), 2, "Fay");
  const lostB = await booking(await dinner("40 days"), 1, "Lea");   // host email: reply lost, then retried by the schedule
  const sweepB = await booking(await dinner("40 days"), 1, "Sol");  // host email: uncertain past the retry window
  const zDinner = await dinner("40 days", 4);
  const z1 = await booking(zDinner, 2, "Zia");   // Ticket 03: Ziina test refund
  const z2 = await booking(zDinner, 1, "Zed");   // create reply lost, found by a later run
  const z3 = await booking(await dinner("40 days"), 1, "Zoe"); // Ziina refuses the refund
  const z4 = await booking(await dinner("40 days"), 1, "Zak"); // no answer and nothing created: ambiguous, host review
  const z5 = await booking(await dinner("40 days"), 1, "Zen"); // Ziina answers with an id of its own
  const dupDinner = await dinner("40 days");
  const dup = await booking(dupDinner, 2, "Dov");                    // paid twice: also owes a duplicate-payment refund
  await sql.query(
    `insert into payments (booking_id, ziina_id, amount_fils, test, status, resolution, note, created_at)
     values ($1, $2, 52000, true, 'completed', 'refund_needed', 'Booking was already paid by another payment', now() - interval '1 minute')`,
    [dup, `pi_verify08_extra_${dup}`]);
  await sql.query("update dinners set price_fils = 99900 where id = $1", [main]); // refunds use the original charge

  // ---------------- Phase 1: the simulated provider leaves refunds pending ----------------
  await startWorker("pending");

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
  assert.deepEqual([again.status, again.body.justCancelled, again.body.cancellation.refund], [200, false, { status: "pending", amountFils: 52000, simulated: true }]);
  assert.deepEqual([(await state(a)).status, (await state(a)).refunds, (await state(a)).refund_fils], ["cancelled", 1, 52000]);
  assert.equal(await seatsLeft(main), 0, "seats were released once: 2 back, now held by the new buyer, never more");
  assert.equal((await view(sign(a))).body.status, "cancelled", "the link still opens, read-only, to follow the refund");
  console.log("✓ 5 concurrent + 1 repeated submissions: one cancellation, one refund of AED 520, 2 seats back on sale at once (held by another buyer straight away)");

  // 5. The host sees who cancelled and the refund state; one host email.
  let H = await hostView(main), hA = H.bookings.find((x) => x.id === a);
  assert.equal(H.confirmedSeats, 1);
  assert.deepEqual([hA.booking, hA.payment, hA.cancellation.by, hA.cancellation.seatsReleased, hA.booker.name], ["cancelled", "refund_pending", "buyer", 2, "Ana"]);
  assert.match(hA.attention, /^Cancelled by the guest; 2 seats released\. The simulated refund is pending\.$/);
  assert.deepEqual([hA.needsAction, hA.cancellation.refund.needsReview], [false, false], "an ordinary pending refund is waited for, not acted on");
  // The same pending cancellation refund with an extra payment still owed: the extra refund needs the host now.
  const [extraPay] = await sql.query(`insert into payments (booking_id, amount_fils, test, status, resolution, note)
    values ($1, 52000, true, 'completed', 'refund_needed', 'Booking was already paid by another payment') returning id`, [a]);
  const hAx = (await hostView(main)).bookings.find((x) => x.id === a);
  assert.deepEqual([hAx.payment, hAx.refundsNeeded, hAx.needsAction, hAx.cancellation.refund.needsReview], ["refund_pending", 1, true, false],
    "an extra payment to refund stays actionable while the cancellation refund is pending");
  await sql.query("delete from payments where id = $1", [extraPay.id]);
  await waitFor(() => hostEmails(a).length > 0, "the host email (sent after the response)");
  await new Promise((r) => setTimeout(r, 1000));
  assert.equal(hostEmails(a).length, 1, "one host email for 6 submissions");
  const mail = hostEmails(a)[0].body;
  assert.deepEqual(mail.to, ["host@example.test"]);
  assert.match(mail.subject, /^Cancellation · AB-[0-9A-F]{8} · 2 seats released$/);
  assert.ok(mail.text.includes("Ana cancelled booking") && mail.text.includes("Seats released to sale: 2 seats") && mail.text.includes("AED 520, simulated (test policy)"));
  console.log("✓ host dashboard: Ana cancelled, 2 seats released, refund pending (needs attention); one host email naming who and how many seats");
  stopWorker();

  // ---------------- Phase 2: the provider completes refunds ----------------
  await startWorker("completed");
  await fetch(`${BASE}/__scheduled`);
  assert.deepEqual([(await state(a)).refund, (await state(a)).refunds], ["completed", 1], "the scheduled check resolved the pending refund, no new one");
  const yR = await cancel(sign(y));
  assert.deepEqual([yR.body.status, yR.body.cancellation.refund.status, yR.body.cancellation.refund.amountFils], ["cancelled", "completed", 78000]);
  H = await hostView(main); hA = H.bookings.find((x) => x.id === a);
  assert.deepEqual([hA.payment, hA.attention], ["refunded", null], "completed refunds leave the attention list");

  // 6. One booking, two refund obligations: the cancellation refund completes, the duplicate payment's stays visible.
  const before6 = (await hostView(dupDinner)).bookings.find((x) => x.id === dup);
  assert.equal(before6.attention, "Booking confirmed. An extra payment was received and needs a refund.");
  const dupR = await cancel(sign(dup));
  assert.deepEqual([dupR.body.status, dupR.body.cancellation.refund.status, dupR.body.cancellation.refund.amountFils], ["cancelled", "completed", 52000]);
  const hD = (await hostView(dupDinner)).bookings.find((x) => x.id === dup);
  assert.deepEqual([hD.booking, hD.payment, hD.refundsNeeded], ["cancelled", "refunded", 1]);
  assert.equal(hD.attention, "Cancelled by the guest; the cancellation refund is complete. An extra payment was received and needs a refund.");
  assert.equal((await state(dup)).refunds, 1, "one cancellation refund; the duplicate payment keeps its own refund_needed record");
  console.log("✓ a cancelled booking that was also paid twice stays in Needs attention for the extra payment after its cancellation refund completes");

  // 7. Host email: the reply is lost; the scheduled job retries it with the same request, with no second guest submission.
  hostMode = "slowLost";
  const t0 = Date.now(), lR = await cancel(sign(lostB)), took = Date.now() - t0;
  assert.deepEqual([lR.status, lR.body.justCancelled, lR.body.cancellation.refund.status], [200, true, "completed"]);
  assert.ok(took < 3000, `the cancellation answered in ${took} ms, without waiting for the 4-second email`);
  await waitFor(async () => (await hostDelivery(lostB))?.last_error, "the lost reply to be recorded");
  hostMode = "ok";
  assert.deepEqual(await hostDelivery(lostB), { status: "sending", attempts: 1, stored: true, last_error: "503: service_unavailable" });
  await fetch(`${BASE}/__scheduled`);
  assert.equal(hostEmails(lostB).length, 1, "no retry within 2 minutes of the last attempt");
  await sql.query("update email_deliveries set updated_at = now() - interval '3 minutes' where booking_id = $1", [lostB]);
  await fetch(`${BASE}/__scheduled`);
  const [l1, l2] = hostEmails(lostB);
  assert.equal(hostEmails(lostB).length, 2, "the schedule retried once");
  assert.deepEqual([l2.key, l2.raw], [l1.key, l1.raw], "same idempotency key and the exact same request");
  assert.equal(delivered.filter((k) => k === l1.key).length, 1, "the provider delivered it once");
  assert.deepEqual(await hostDelivery(lostB), { status: "sent", attempts: 2, stored: false, last_error: null }, "stored request cleared");
  await fetch(`${BASE}/__scheduled`);
  assert.equal(hostEmails(lostB).length, 2, "nothing more once sent");
  // Retries end: an answer still unknown past the 23-hour window closes as failed and the stored request is cleared.
  hostMode = "slowLost";
  await cancel(sign(sweepB));
  await waitFor(async () => (await hostDelivery(sweepB))?.last_error, "the second lost reply");
  hostMode = "ok";
  await sql.query("update email_deliveries set created_at = now() - interval '24 hours', updated_at = now() - interval '24 hours' where booking_id = $1", [sweepB]);
  await fetch(`${BASE}/__scheduled`);
  assert.deepEqual(await hostDelivery(sweepB), { status: "failed", attempts: 5, stored: false, last_error: "Delivery could not be confirmed. Review in Resend." });
  assert.equal(hostEmails(sweepB).length, 1, "not retried after the window");
  console.log(`✓ host email: the cancellation answered in ${took} ms without waiting; a lost reply is retried by the schedule (no second guest submission) with the same key and request, delivered once, and the stored request cleared; past 23 h it closes as failed`);
  stopWorker();

  // ---------------- Phase 3: the provider fails refunds ----------------
  await startWorker("failed");
  const fR = await cancel(sign(f));
  assert.deepEqual([fR.body.status, fR.body.cancellation.refund.status], ["cancelled", "failed"]);
  await cancel(sign(f));
  await fetch(`${BASE}/__scheduled`);
  assert.deepEqual([(await state(f)).refund, (await state(f)).refunds], ["failed", 1], "a failed refund is not retried or duplicated automatically");
  const fDinner = (await sql.query("select dinner_id from bookings where id = $1", [f]))[0].dinner_id;
  const hF = (await hostView(fDinner)).bookings.find((x) => x.id === f);
  assert.deepEqual([hF.booking, hF.payment], ["cancelled", "refund_failed"]);
  assert.match(hF.attention, /The simulated refund failed and needs following up\.$/);
  await waitFor(() => hostEmails(f).length > 0, "Fay's host email");
  assert.equal(hostEmails(f).length, 1);
  console.log("✓ refund states: pending → completed by the scheduled check; completed straight away; failed stays failed and needs the host; booking status stays 'cancelled' throughout");
  // Ticket 03: with no signing secret configured, every webhook is refused, signed or not.
  const WEBHOOK_SECRET = "verify-08-webhook-secret";
  const signedHook = (body, secret = WEBHOOK_SECRET) => fetch(`${BASE}/api/ziina/webhook`, { method: "POST", body,
    headers: { "content-type": "application/json", ...(secret ? { "x-hmac-signature": createHmac("sha256", secret).update(body).digest("hex") } : {}) } });
  const anyHook = JSON.stringify({ event: "refund.status.updated", data: { id: "x" } });
  assert.deepEqual([(await signedHook(anyHook)).status, (await signedHook(anyHook, null)).status], [503, 503]);
  stopWorker();

  // ---------------- Phase 4 (Ticket 03): refunds through Ziina (stand-in) ----------------
  await startWorker("completed", ["--var", "ZIINA_REFUNDS:true", "--var", "ZIINA_API_URL:http://127.0.0.1:8780", "--var", "ZIINA_API_KEY:verify-key",
    "--var", `ZIINA_WEBHOOK_SECRET:${WEBHOOK_SECRET}`]);
  const refundRow = async (id) => (await sql.query("select id, status, simulated, provider_id, attempts, last_error, amount_fils from refunds where booking_id = $1", [id]))[0];
  const zOf = (r) => zCreates.filter((c) => c.id === r.id);
  const zLeft = await seatsLeft(zDinner);
  await Promise.all([...Array(5)].map(() => cancel(sign(z1))));
  await cancel(sign(z1));
  let r1 = await refundRow(z1);
  assert.equal(r1.simulated, false, "a Ziina refund, not simulated");
  assert.equal(zOf(r1).length, 1, "6 submissions: one refund created at Ziina");
  assert.deepEqual(zOf(r1)[0], { id: r1.id, payment_intent_id: `pi_verify08_${z1}`, amount: 52000, currency_code: "AED", test: true });
  assert.deepEqual([r1.status, r1.provider_id], ["pending", r1.id], "Ziina's pending state recorded");
  assert.equal(await seatsLeft(zDinner), zLeft + 2, "seats back on sale");
  assert.equal((await hostView(zDinner)).bookings.find((b) => b.id === z1).payment, "refund_pending");
  // Ziina completes it: a refund.status.updated webhook prompts a read, and only Ziina's answer changes the state.
  const hookBody = JSON.stringify({ event: "refund.status.updated", data: { id: r1.id, status: "completed" } });
  const hook = () => signedHook(hookBody);
  assert.deepEqual([(await signedHook(hookBody, null)).status, (await signedHook(hookBody, "wrong-secret")).status], [401, 401],
    "unsigned or wrongly signed webhooks are refused");
  assert.equal((await hook()).status, 200);
  assert.equal((await refundRow(z1)).status, "pending", "the webhook body alone changes nothing");
  zRefunds.get(r1.id).status = "completed";
  await Promise.all([hook(), hook()]);
  r1 = await refundRow(z1);
  assert.equal(r1.status, "completed");
  const zb = (await hostView(zDinner)).bookings.find((b) => b.id === z1);
  assert.deepEqual([zb.payment, zb.cancellation.refund.simulated, zb.cancellation.refund.amountFils], ["refunded", false, 52000]);
  assert.equal((await view(sign(z1))).body.cancellation.refund.status, "completed");
  assert.equal(zOf(r1).length, 1, "still one refund at Ziina");
  console.log("✓ Ziina refunds (stand-in): 6 submissions create one refund at Ziina for the original charge (AED 520, AED, test) under the refund's own id; seats back on sale; pending until Ziina reports completed (a webhook prompts a read, its body alone changes nothing); host and Manage Booking show it");

  // A lost create reply: a later run (after the 1-minute claim) finds it by its id instead of creating it again.
  zMode = "lost";
  await cancel(sign(z2));
  zMode = "ok";
  let r2 = await refundRow(z2);
  assert.deepEqual([r2.status, r2.provider_id, r2.attempts, zOf(r2).length], ["pending", null, 1, 1]);
  await fetch(`${BASE}/__scheduled`);
  assert.equal(zOf(r2).length, 1, "no second create within a minute");
  await sql.query("update refunds set updated_at = now() - interval '2 minutes' where id = $1", [r2.id]);
  await Promise.all([fetch(`${BASE}/__scheduled`), fetch(`${BASE}/__scheduled`)]);
  r2 = await refundRow(z2);
  assert.deepEqual([r2.status, r2.provider_id, zOf(r2).length], ["pending", r2.id, 1], "found by its id, not created again");
  // Ziina refuses a refund: failed straight away, shown to the host.
  zMode = "refuse";
  await cancel(sign(z3));
  zMode = "ok";
  const r3 = await refundRow(z3);
  assert.deepEqual([r3.status, r3.last_error], ["failed", "Ziina 400: INSUFFICIENT_BALANCE"]);
  const z3Dinner = (await sql.query("select dinner_id from bookings where id = $1", [z3]))[0].dinner_id;
  assert.equal((await hostView(z3Dinner)).bookings[0].payment, "refund_failed");
  console.log("✓ Ziina refunds (stand-in): a lost create reply is found by its id on a later run and never created twice; a refused refund fails at once and is shown to the host");

  // Ambiguous: no answer, and Ziina has no record of it. It is never created again; it stays pending with a note
  // in Needs attention until the host checks Ziina.
  zMode = "dropped";
  await cancel(sign(z4));
  zMode = "ok";
  let r4 = await refundRow(z4);
  await sql.query("update refunds set updated_at = now() - interval '2 minutes' where id = $1", [r4.id]);
  await Promise.all([fetch(`${BASE}/__scheduled`), fetch(`${BASE}/__scheduled`)]);
  await sql.query("update refunds set updated_at = now() - interval '2 minutes' where id = $1", [r4.id]);
  await fetch(`${BASE}/__scheduled`);
  r4 = await refundRow(z4);
  assert.deepEqual([r4.status, zOf(r4).length], ["pending", 1], "one create only; no automatic second create");
  assert.match(r4.last_error, /no clear answer/);
  const z4Dinner = (await sql.query("select dinner_id from bookings where id = $1", [z4]))[0].dinner_id;
  const z4View = (await hostView(z4Dinner)).bookings[0];
  assert.equal(z4View.payment, "refund_pending");
  assert.match(z4View.attention, /The refund needs review: ziina gave no clear answer/);
  assert.deepEqual([z4View.cancellation.refund.needsReview, z4View.needsAction], [true, true], "a flagged pending refund needs the host");
  // Ziina keeps the refund under its own id: it is tracked by that id and flagged until it completes.
  zMode = "otherId";
  await cancel(sign(z5));
  zMode = "ok";
  let r5 = await refundRow(z5);
  assert.ok(r5.provider_id.startsWith("zr_") && r5.provider_id !== r5.id);
  assert.match(r5.last_error, /not the id we sent/);
  zRefunds.get(r5.provider_id).status = "completed";
  await fetch(`${BASE}/__scheduled`);
  r5 = await refundRow(z5);
  assert.deepEqual([r5.status, r5.last_error], ["completed", null]);
  console.log("✓ Ziina refunds (stand-in): an unanswered refund Ziina has no record of is never created again and stays pending with a review note in Needs attention; a refund Ziina keeps under its own id is flagged, tracked by that id, and cleared when it completes; webhooks need a configured secret and a valid signature");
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
