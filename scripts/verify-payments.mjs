// Ticket 03 checks: Ziina payments against the real Worker (wrangler dev) and the Neon database in .dev.vars, with a
// local stand-in for Ziina's API (same endpoints and fields as docs.ziina.com) so every outcome can be forced.
// Creates its own test dinners and deletes only those (and their bookings and payments) afterwards.
// Usage: npm run verify:payments
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createHmac } from "node:crypto";
import { spawn, execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { neon } from "@neondatabase/serverless";

const vars = Object.fromEntries(readFileSync(new URL("../.dev.vars", import.meta.url), "utf8")
  .split(/\r?\n/).filter((l) => /^\w+=/.test(l)).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).trim()]));
const sql = neon(vars.DATABASE_URL);
const testDinnerIds = [];
const SECRET = "verify-webhook-secret";

// Fake Ziina: POST /payment_intent, GET /payment_intent/:id. Tests change intent status/amount directly.
const intents = new Map();
const created = [];
let createDelay = 0;
const ziina = createServer(async (req, res) => {
  let raw = "";
  for await (const c of req) raw += c;
  res.setHeader("content-type", "application/json");
  if (req.headers.authorization !== "Bearer verify-key") return res.writeHead(401).end("{}");
  if (req.method === "POST" && req.url === "/payment_intent") {
    const body = JSON.parse(raw);
    if (createDelay) await new Promise((r) => setTimeout(r, createDelay)); // a slow Ziina (check 10)
    const id = `pi_verify_${created.length + 1}`;
    const intent = { id, amount: body.amount, currency_code: body.currency_code, status: "requires_payment_instrument",
      redirect_url: `https://pay.example.test/${id}` };
    intents.set(id, intent);
    created.push({ id, body });
    return res.end(JSON.stringify(intent));
  }
  const intent = intents.get(decodeURIComponent(req.url.replace("/payment_intent/", "")));
  if (req.method === "GET" && intent) return res.end(JSON.stringify(intent));
  res.writeHead(404).end("{}");
}).listen(8791, "127.0.0.1");

// Resend stand-in (Ticket 03 confirmations). A repeated key with the same bytes returns the first id without
// delivering again; a key in `lose` is accepted once and its reply lost (503).
const emails = [], deliveredKeys = [], acceptedMail = new Map(), lose = new Set();
const resend = createServer(async (req, res) => {
  let raw = "";
  for await (const c of req) raw += c;
  const key = req.headers["idempotency-key"];
  emails.push({ key, raw, body: JSON.parse(raw) });
  res.setHeader("content-type", "application/json");
  const prior = acceptedMail.get(key);
  if (prior) return prior.raw === raw ? res.end(JSON.stringify({ id: prior.id })) : res.writeHead(409).end(JSON.stringify({ name: "invalid_idempotent_request" }));
  acceptedMail.set(key, { id: `email_${acceptedMail.size + 1}`, raw });
  deliveredKeys.push(key);
  if (lose.has(key)) { lose.delete(key); return res.writeHead(503).end(JSON.stringify({ name: "service_unavailable" })); }
  res.end(JSON.stringify({ id: acceptedMail.get(key).id }));
}).listen(8785, "127.0.0.1");
const confirmations = (h) => emails.filter((e) => e.key === `confirmation/${h.id}`);

const BASE = "http://127.0.0.1:8798";
const worker = spawn("npx", ["wrangler", "dev", "--port", "8798", "--ip", "127.0.0.1", "--test-scheduled",
  "--var", "ZIINA_API_URL:http://127.0.0.1:8791", "--var", "ZIINA_API_KEY:verify-key",
  "--var", `ZIINA_WEBHOOK_SECRET:${SECRET}`, "--var", "ZIINA_TEST:true",
  "--var", "REMINDER_TEST_SCOPE:verify-03-none", "--var", "REFUND_TEST_SCOPE:verify-03-none",
  "--var", "HOST_NOTIFY_EMAIL:host@example.test",
  // Ticket 03: confirmation emails go to the stand-in; the scheduled confirmation retry is limited to this check's dinners.
  "--var", "RESEND_API_URL:http://127.0.0.1:8785", "--var", "RESEND_API_KEY:verify-key", "--var", `SITE_URL:${BASE}`,
  "--var", "MANAGE_LINK_SECRET:verify-03-link-secret-not-used-anywhere-else", "--var", "\"CONFIRMATION_RETRY_VENUE:VERIFY-03 test dinner\"", // quoted: the shell would split it
  ], { shell: true, stdio: "ignore" });

let liveWorker; // check 14
const booker = { name: "Sample Booker", email: "booker@example.test", phone: "+971 50 000 0000" };
const guests = (n) => Array.from({ length: n }, (_, i) => ({ name: `Sample Guest ${i + 1}`, allergies: [], diet: "No restriction", notes: "" }));
const newDinner = async (capacity, price = 26000) => {
  const [d] = await sql.query(
    "insert into dinners (starts_at, venue, capacity, price_fils, status) values ('2031-04-01T19:30:00+04:00', 'VERIFY-03 test dinner', $1, $2, 'published') returning id",
    [capacity, price]);
  testDinnerIds.push(d.id);
  return d.id;
};
const call = async (path, { method = "GET", body, token, origin = BASE } = {}) => {
  const r = await fetch(BASE + path, { method, body: body && JSON.stringify(body),
    headers: { "content-type": "application/json", origin, ...(token ? { "x-hold-token": token } : {}) } });
  return { status: r.status, body: await r.json().catch(() => null) };
};
const hold = async (dinnerId, seats, withDetails = true) => {
  const { status, body } = await call("/api/holds", { method: "POST", body: { dinnerId, seats } });
  assert.equal(status, 201);
  if (withDetails) assert.equal((await call(`/api/holds/${body.id}/details`, { method: "PUT", token: body.token, body: { booker, guests: guests(seats) } })).status, 200);
  return body;
};
const pay = (h, opts = {}) => call(`/api/holds/${h.id}/pay`, { method: "POST", token: h.token, ...opts });
const outcome = async (h) => (await call(`/api/holds/${h.id}/payment`, { token: h.token })).body.outcome;
const intentOf = (h) => created.filter((c) => c.body.success_url.includes(h.id)).at(-1).id;
const setIntent = (h, status, extra = {}) => Object.assign(intents.get(intentOf(h)), { status, ...extra });
const webhook = (h, secret = SECRET) => {
  const raw = JSON.stringify({ event: "payment_intent.status.updated", data: { id: intentOf(h), status: "completed" } });
  return fetch(BASE + "/api/ziina/webhook", { method: "POST", body: raw,
    headers: { "content-type": "application/json", "x-hmac-signature": createHmac("sha256", secret).update(raw).digest("hex") } });
};
const expireHold = (h) => sql.query("update bookings set hold_expires_at = now() - interval '1 second' where id = $1", [h.id]);
const booking = async (h) => (await sql.query("select status, confirmed_payment_id, confirmed_at from bookings where id = $1", [h.id]))[0];
const payments = (h) => sql.query("select id, ziina_id, status, resolution, note, amount_fils from payments where booking_id = $1 order by created_at", [h.id]);

try {
  for (let i = 0; ; i++) {
    try { if ((await fetch(BASE + "/api/dinners")).ok) break; } catch {}
    if (i > 60) throw new Error("wrangler dev did not start");
    await new Promise((r) => setTimeout(r, 1000));
  }

  // 1. The server prices the payment from the stored booking, sends the buyer to Ziina, and reuses an open payment.
  const d1 = await newDinner(10);
  const h1 = await hold(d1, 2, false);
  assert.equal((await pay(h1)).status, 409, "details must be saved before paying");
  assert.equal((await call(`/api/holds/${h1.id}/details`, { method: "PUT", token: h1.token, body: { booker, guests: guests(2) } })).status, 200);
  await sql.query("update dinners set price_fils = 99900 where id = $1", [d1]); // price change after the hold
  assert.equal((await pay(h1, { token: "wrong" })).status, 404);
  assert.equal((await pay(h1, { origin: "https://evil.example" })).status, 403);
  const p1 = await pay(h1);
  assert.equal(p1.status, 200);
  assert.equal(p1.body.redirectUrl, `https://pay.example.test/${intentOf(h1)}`);
  const sent = created.at(-1).body;
  assert.equal(sent.amount, 2 * 26000, "2 seats × the stored AED 260, not the new price");
  assert.equal(sent.currency_code, "AED");
  assert.equal(sent.test, true);
  const [{ ms }] = await sql.query("select floor(extract(epoch from hold_expires_at) * 1000)::bigint::text as ms from bookings where id = $1", [h1.id]);
  assert.equal(sent.expiry, ms, "Ziina checkout expires with the hold");
  assert.match(sent.success_url, new RegExp(`/payment\\.html\\?booking=${h1.id}&result=success$`));
  assert.equal((await pay(h1)).body.redirectUrl, p1.body.redirectUrl, "paying again reuses the open payment");
  assert.equal(created.filter((c) => c.body.success_url.includes(h1.id)).length, 1);
  assert.equal(await outcome(h1), "unpaid");
  console.log("✓ Pay needs saved details, charges the stored seats × stored price in AED (test mode), expires with the hold, and reuses an open payment");

  // 2. Verified success confirms once: a bad signature changes nothing; repeated webhooks and status reads don't repeat it.
  setIntent(h1, "completed");
  assert.equal((await webhook(h1, "wrong-secret")).status, 401);
  assert.equal((await booking(h1)).status, "held", "an unsigned webhook confirms nothing");
  const unsignedBody = await fetch(BASE + "/api/ziina/webhook", { method: "POST", body: "{}" });
  assert.equal(unsignedBody.status, 401);
  assert.equal((await webhook(h1)).status, 200);
  const first = await booking(h1);
  assert.equal(first.status, "confirmed");
  await Promise.all([...Array(10)].map(() => webhook(h1)).concat([...Array(5)].map(() => outcome(h1))));
  const again = await booking(h1);
  assert.equal(again.status, "confirmed");
  assert.equal(again.confirmed_at.getTime(), first.confirmed_at.getTime(), "confirmed exactly once");
  const [pay1] = await payments(h1);
  assert.equal(again.confirmed_payment_id, pay1.id);
  assert.deepEqual([pay1.status, pay1.resolution, pay1.amount_fils], ["completed", "confirmed", 52000]);
  assert.equal(await outcome(h1), "confirmed");
  assert.equal((await pay(h1)).status, 409, "a confirmed booking can't start another payment");
  console.log("✓ a signed, verified payment confirms the booking once; 10 repeated webhooks + 5 status reads change nothing; bad signatures refused");

  // 3. Closed tab and no webhook: the scheduled check reads Ziina and confirms.
  const h3 = await hold(d1, 1);
  await pay(h3);
  setIntent(h3, "completed");
  assert.equal((await fetch(`${BASE}/cdn-cgi/handler/scheduled?cron=*/30+*+*+*+*`)).status, 200);
  assert.equal((await booking(h3)).status, "confirmed");
  console.log("✓ closed browser: with no return visit and no webhook, the scheduled check confirms the paid booking");

  // 4. Pending and failed are distinct; a failed attempt can retry while the hold is live.
  const h4 = await hold(d1, 1);
  await pay(h4);
  setIntent(h4, "pending");
  assert.equal(await outcome(h4), "pending");
  assert.equal((await pay(h4)).status, 409, "no second payment while one is processing");
  setIntent(h4, "failed");
  assert.equal(await outcome(h4), "failed");
  const retry = await pay(h4);
  assert.equal(retry.status, 200);
  assert.notEqual(retry.body.redirectUrl, `https://pay.example.test/${created.find((c) => c.body.success_url.includes(h4.id)).id}`, "retry is a new payment");
  assert.deepEqual((await payments(h4)).map((p) => p.status), ["failed", "requires_payment_instrument"]);
  setIntent(h4, "completed");
  assert.equal(await outcome(h4), "confirmed");
  console.log("✓ pending and failed are reported separately; a failed payment retries as a new payment while the hold is live, then confirms");

  // 5. An expired hold can't start a payment.
  const h5 = await hold(d1, 1);
  await expireHold(h5);
  assert.equal((await pay(h5)).status, 410);
  assert.equal(await outcome(h5), "expired");
  assert.equal((await payments(h5)).length, 0);
  console.log("✓ an expired hold cannot start a payment and reads as expired");

  // 6. Late payment, group still fits: confirmed.
  const h6 = await hold(d1, 2);
  await pay(h6);
  await expireHold(h6);
  setIntent(h6, "completed");
  assert.equal(await outcome(h6), "confirmed");
  console.log("✓ a verified payment after expiry confirms when the whole group still fits");

  // 7. Late payment, group no longer fits: not confirmed, flagged for refund; the other buyer keeps their seats.
  const d7 = await newDinner(2);
  const a = await hold(d7, 2);
  await pay(a);
  await expireHold(a);
  const b = await hold(d7, 2); // seats went back on sale and someone else took them
  setIntent(a, "completed");
  assert.equal(await outcome(a), "unconfirmed");
  const [late] = await payments(a);
  assert.deepEqual([late.status, late.resolution, late.note], ["completed", "refund_needed", "Seats were no longer available when the late payment arrived"]);
  assert.equal((await booking(a)).status, "held");
  assert.equal((await booking(b)).status, "held");
  const [{ taken }] = await sql.query(
    "select coalesce(sum(seats), 0)::int taken from bookings where dinner_id = $1 and (status = 'confirmed' or (status = 'held' and hold_expires_at > now()))", [d7]);
  assert.equal(taken, 2, "never over capacity");
  console.log("✓ a late payment that no longer fits is not confirmed, reads as 'could not confirm', and is flagged refund_needed");

  // 8. Released hold and wrong amount are never confirmed.
  const h8 = await hold(d1, 1);
  await pay(h8);
  assert.equal((await call(`/api/holds/${h8.id}`, { method: "DELETE", token: h8.token })).status, 204);
  setIntent(h8, "completed");
  assert.equal(await outcome(h8), "unconfirmed");
  assert.equal((await payments(h8))[0].note, "Hold was released before payment");
  const h9 = await hold(d1, 1);
  await pay(h9);
  setIntent(h9, "completed", { amount: 100 });
  assert.equal(await outcome(h9), "unconfirmed");
  assert.equal((await payments(h9))[0].note, "Amount or currency did not match the booking: Ziina shows AED 1.00");
  console.log("✓ a payment for a released hold or with the wrong amount is never confirmed and is flagged refund_needed");

  // 9. Confirmation email follows verified settlement: one per confirmed booking, however many updates arrive.
  for (const h of [h1, h3]) {
    assert.equal(confirmations(h).length, 1, "one confirmation request");
    assert.deepEqual(confirmations(h)[0].body.to, [booker.email]);
  }
  for (const h of [h8, h9]) assert.equal(confirmations(h).length, 0, "no confirmation for an unconfirmed booking");
  await Promise.all([webhook(h1), webhook(h3), outcome(h1), fetch(`${BASE}/cdn-cgi/handler/scheduled`)]);
  assert.equal(confirmations(h1).length + confirmations(h3).length, 2, "repeat updates and a scheduled run send nothing more");
  // A lost reply: the scheduled retry sends the exact request again, and it is delivered once.
  const h10 = await hold(d1, 2);
  await pay(h10);
  setIntent(h10, "completed");
  lose.add(`confirmation/${h10.id}`);
  assert.equal((await webhook(h10)).status, 200);
  const rec = async () => (await sql.query("select status, attempts, request_body is not null as stored from email_deliveries where booking_id = $1 and kind = 'confirmation'", [h10.id]))[0];
  assert.deepEqual(await rec(), { status: "sending", attempts: 1, stored: true });
  await Promise.all([webhook(h10), outcome(h10), fetch(`${BASE}/cdn-cgi/handler/scheduled`)]);
  assert.equal(confirmations(h10).length, 1, "no retry within 2 minutes, and a settled payment doesn't send again");
  await sql.query("update email_deliveries set updated_at = now() - interval '3 minutes' where booking_id = $1", [h10.id]);
  await Promise.all([fetch(`${BASE}/cdn-cgi/handler/scheduled`), fetch(`${BASE}/cdn-cgi/handler/scheduled`)]);
  const [c1, c2] = confirmations(h10);
  assert.equal(confirmations(h10).length, 2);
  assert.equal(c2.raw, c1.raw, "the retry repeats the exact request");
  assert.equal(deliveredKeys.filter((k) => k === c1.key).length, 1, "delivered once");
  assert.deepEqual(await rec(), { status: "sent", attempts: 2, stored: false });
  console.log("✓ the confirmation email follows verified settlement: one per confirmed booking across repeated webhooks, status reads and scheduled runs; none for unconfirmed payments; a lost reply is retried by the scheduled job with the exact request and delivered once");

  // 10. Overlapping Pay submissions share one Ziina creation: Ziina answers slowly, and the second request waits for
  // the first one's payment instead of creating its own.
  const d10 = await newDinner(4);
  const h11 = await hold(d10, 2);
  createDelay = 3000;
  const [o1, o2] = await Promise.all([pay(h11), pay(h11)]);
  createDelay = 0;
  assert.deepEqual([o1.status, o2.status], [200, 200], "both requests get the checkout");
  assert.equal(o2.body.redirectUrl, o1.body.redirectUrl, "the same Ziina checkout");
  assert.equal(created.filter((c) => c.body.success_url.includes(h11.id)).length, 1, "one intent created at Ziina");
  assert.equal((await payments(h11)).length, 1, "one payment record");
  console.log("✓ two overlapping Pay requests while Ziina answers slowly (3 s): one Ziina intent and one payment record; both get the same checkout");

  // 11. Settlement saved the booking, but the request stopped before the first confirmation attempt (no delivery
  // record). The scheduled job recovers it once the booking is 2 minutes old, and sends it exactly once.
  const settleWithoutEmail = async (h, confirmedAgo) => {
    const [p] = await payments(h);
    await sql.query("update payments set status = 'completed', resolution = 'confirmed', updated_at = now() where id = $1", [p.id]);
    await sql.query("update bookings set status = 'confirmed', confirmed_payment_id = $2, confirmed_at = now() - $3::interval where id = $1", [h.id, p.id, confirmedAgo]);
  };
  const h12 = await hold(d10, 1), h13 = await hold(d10, 1);
  await pay(h12); await pay(h13);
  await settleWithoutEmail(h12, "5 minutes");
  await settleWithoutEmail(h13, "30 seconds");
  const record = async (h) => (await sql.query("select status, attempts from email_deliveries where booking_id = $1 and kind = 'confirmation'", [h.id]))[0];
  assert.equal(await record(h12), undefined, "no delivery record to start with");
  await Promise.all([fetch(`${BASE}/cdn-cgi/handler/scheduled`), fetch(`${BASE}/cdn-cgi/handler/scheduled`)]);
  await fetch(`${BASE}/cdn-cgi/handler/scheduled`);
  assert.equal(confirmations(h12).length, 1, "the missing confirmation is sent once across three scheduled runs");
  assert.equal(deliveredKeys.filter((k) => k === `confirmation/${h12.id}`).length, 1);
  assert.deepEqual(await record(h12), { status: "sent", attempts: 1 });
  assert.equal(confirmations(h13).length, 0, "a booking confirmed 30 seconds ago is left to the request that settled it");
  await sql.query("update bookings set confirmed_at = now() - interval '3 minutes' where id = $1", [h13.id]);
  await fetch(`${BASE}/cdn-cgi/handler/scheduled`);
  assert.equal(confirmations(h13).length, 1);
  console.log("✓ a verified booking whose first confirmation never created a record is sent by the scheduled job exactly once (after 2 minutes; three overlapping and repeated runs)");

  // 12. Payments Ziina can't answer for don't block newer ones: 12 older stuck payments, then one that was paid.
  const d12 = await newDinner(20);
  for (let i = 0; i < 12; i++) {
    const s = await hold(d12, 1);
    await sql.query("insert into payments (booking_id, ziina_id, amount_fils, test, status, created_at, updated_at) values ($1, $2, 26000, true, 'pending', now() - interval '1 day', now() - interval '1 day')", [s.id, `pi_verify_unknown_${s.id}`]);
  }
  const h14 = await hold(d12, 1);
  await pay(h14);
  setIntent(h14, "completed");
  let runs = 0;
  do { await fetch(`${BASE}/cdn-cgi/handler/scheduled`); runs++; } while (runs < 5 && (await payments(h14))[0].resolution !== "confirmed");
  assert.equal((await payments(h14))[0].resolution, "confirmed", "reached within a few runs");
  console.log(`✓ 12 payments Ziina can't answer for don't block a newer paid one (confirmed in run ${runs})`);

  // 13. One failing scheduled step doesn't stop the others, and the run still reports the failure. Payment switch.
  const { runSteps, paymentMode } = await import("../src/worker.js");
  const ran = [];
  await assert.rejects(runSteps({ a: async () => ran.push("a"), b: async () => { throw new Error("stand-in failure"); }, c: async () => ran.push("c") }), /failed: b$/);
  assert.deepEqual(ran, ["a", "c"]);
  assert.deepEqual([{}, { ZIINA_TEST: "true" }, { ZIINA_LIVE: "true" }, { ZIINA_TEST: "true", ZIINA_LIVE: "true" }, { ZIINA_TEST: "false" }, { ZIINA_LIVE: "true", PUBLIC_PREVIEW: "true" }, { ZIINA_TEST: "true", PUBLIC_PREVIEW: "true" }]
    .map(paymentMode), [null, "test", "live", null, null, null, null]);
  console.log("✓ a failing scheduled step doesn't stop the later ones; payments are off unless exactly one of test or live is on, and always off on the preview");

  // 14. Live mode (the stand-in Ziina, no real money): the payment is created as live and its guest gets the confirmation.
  const LIVE = "http://127.0.0.1:8745";
  liveWorker = spawn("npx", ["wrangler", "dev", "--port", "8745", "--ip", "127.0.0.1", "--persist-to", ".wrangler/verify-payments-live",
    "--var", "ZIINA_API_URL:http://127.0.0.1:8791", "--var", "ZIINA_API_KEY:verify-key", "--var", `ZIINA_WEBHOOK_SECRET:${SECRET}`, "--var", "ZIINA_TEST:false", "--var", "ZIINA_LIVE:true",
    "--var", "RESEND_API_URL:http://127.0.0.1:8785", "--var", "RESEND_API_KEY:verify-key", "--var", `SITE_URL:${LIVE}`, "--var", "MANAGE_LINK_SECRET:verify-03-link-secret-not-used-anywhere-else"], { shell: true, stdio: "ignore" });
  for (let i = 0; ; i++) {
    try { if ((await fetch(LIVE + "/api/config")).ok) break; } catch {}
    if (i > 60) throw new Error("the live-mode worker did not start");
    await new Promise((r) => setTimeout(r, 1000));
  }
  assert.deepEqual(await (await fetch(LIVE + "/api/config")).json(), { payments: true, test: false, preview: false });
  const h15 = await hold(d12, 2);
  const livePay = await fetch(`${LIVE}/api/holds/${h15.id}/pay`, { method: "POST", headers: { "x-hold-token": h15.token, origin: LIVE } });
  assert.equal(livePay.status, 200);
  assert.equal(created.at(-1).body.test, false, "Ziina is asked for a real payment");
  assert.equal((await sql.query("select test from payments where booking_id = $1", [h15.id]))[0].test, false);
  setIntent(h15, "completed");
  const liveStatus = await (await fetch(`${LIVE}/api/holds/${h15.id}/payment`, { headers: { "x-hold-token": h15.token } })).json();
  assert.equal(liveStatus.outcome, "confirmed");
  assert.equal(confirmations(h15).length, 1, "a guest who really paid gets the confirmation");
  console.log("✓ live mode: a real payment is requested, the booking is confirmed and the guest gets one confirmation email");

  console.log("\nAll Ticket 03 checks passed.");
} finally {
  try {
    if (testDinnerIds.length) {
      await sql.query("delete from payments where booking_id in (select id from bookings where dinner_id = any($1::uuid[]))", [testDinnerIds]);
      await sql.query("delete from bookings where dinner_id = any($1::uuid[])", [testDinnerIds]);
      await sql.query("delete from dinners where id = any($1::uuid[])", [testDinnerIds]);
    }
    console.log(`Cleanup: removed the ${testDinnerIds.length} test dinner(s) created by this run, their bookings and payments.`);
  } finally {
    ziina.close(); resend.close();
    for (const w of [worker, liveWorker]) if (w) try { execSync(`taskkill /pid ${w.pid} /T /F`, { stdio: "ignore" }); } catch { w.kill(); }
  }
}
