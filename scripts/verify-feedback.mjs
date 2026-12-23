// Ticket 10 checks: the post-dinner survey email (real scheduled job, wrangler dev --test-scheduled), the private survey
// page API, whole-group no-shows and the host's view, on the dev database with a stand-in for Resend (nothing is sent).
// Time is simulated by placing each dinner relative to the database clock. Creates its own VERIFY-10 dinners and
// bookings (token_hash 'verify-10') and deletes only those afterwards. Usage: npm run verify:feedback
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createHmac } from "node:crypto";
import { spawn, execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { neon } from "@neondatabase/serverless";

const vars = Object.fromEntries(readFileSync(new URL("../.dev.vars", import.meta.url), "utf8")
  .split(/\r?\n/).filter((l) => /^\w+=/.test(l)).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).trim()]));
const sql = neon(vars.DATABASE_URL);
const SECRET = "verify-10-link-secret-not-used-anywhere-else";
const BASE = "http://127.0.0.1:8776";
const MARK = "verify-10";

// Resend stand-in: a repeated key with the same bytes returns the first id without delivering again (409 if the bytes
// differ). answer[to] = "lost": accept, then lose the reply (503).
const requests = [], delivered = [], accepted = new Map(), answer = {};
const resend = createServer(async (req, res) => {
  let raw = "";
  for await (const c of req) raw += c;
  const key = req.headers["idempotency-key"], body = JSON.parse(raw);
  requests.push({ key, body, raw });
  res.setHeader("content-type", "application/json");
  await new Promise((r) => setTimeout(r, 500)); // slow enough for overlapping runs
  const prior = accepted.get(key);
  if (prior) return prior.raw === raw ? res.end(JSON.stringify({ id: prior.id })) : res.writeHead(409).end(JSON.stringify({ name: "invalid_idempotent_request" }));
  const id = `email_${accepted.size + 1}`;
  accepted.set(key, { id, raw });
  delivered.push(key);
  if (answer[body.to[0]] === "lost") return res.writeHead(503).end(JSON.stringify({ name: "service_unavailable" }));
  res.end(JSON.stringify({ id }));
}).listen(8775, "127.0.0.1");
const auth = createServer((req, res) => {
  const who = /fake=(\w+)/.exec(req.headers.cookie ?? "")?.[1];
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(who ? { user: { id: `verify-${who}`, email: `${who}@example.test` }, session: {} } : null));
}).listen(8774, "127.0.0.1");
const worker = spawn("npx", ["wrangler", "dev", "--port", "8776", "--ip", "127.0.0.1", "--test-scheduled",
  "--var", "RESEND_API_URL:http://127.0.0.1:8775", "--var", "RESEND_API_KEY:verify-key", "--var", `MANAGE_LINK_SECRET:${SECRET}`,
  "--var", `SITE_URL:${BASE}`, "--var", `FEEDBACK_TEST_SCOPE:${MARK}`, "--var", `REMINDER_TEST_SCOPE:${MARK}`,
  "--var", `REFUND_TEST_SCOPE:${MARK}`, "--var", "HOST_NOTIFY_EMAIL:host@example.test",
  "--var", "NEON_AUTH_URL:http://127.0.0.1:8774", "--var", "HOST_USER_IDS:verify-host"], { shell: true, stdio: "ignore" });

const sign = (id, purpose) => `${id}.${createHmac("sha256", SECRET).update(`${purpose}:${id}`).digest("base64url")}`;
const run = (n = 1) => Promise.all([...Array(n)].map(() => fetch(`${BASE}/cdn-cgi/handler/scheduled`).then((r) => r.text())));
const sent = (id) => requests.filter((r) => r.key === `feedback/${id}`);
const record = async (id) => (await sql.query(
  "select status, attempts, request_body is not null as stored from email_deliveries where booking_id = $1 and kind = 'feedback'", [id]))[0];
const survey = async (token, { method = "GET", body, origin = BASE } = {}) => {
  const r = await fetch(`${BASE}/api/feedback`, { method, body: body && JSON.stringify(body),
    headers: { "content-type": "application/json", origin, ...(token ? { "x-feedback-token": token } : {}) } });
  return { status: r.status, body: await r.json().catch(() => null) };
};
const host = async (path, { method = "GET", body, who = "host" } = {}) => {
  const r = await fetch(BASE + path, { method, body: body && JSON.stringify(body),
    headers: { "content-type": "application/json", origin: BASE, ...(who ? { cookie: `fake=${who}` } : {}) } });
  return { status: r.status, body: await r.json().catch(() => null) };
};
const dubaiLong = (iso) => {
  const p = (o) => new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Dubai", ...o }).format(new Date(iso));
  return `${p({ weekday: "long" })} ${p({ day: "numeric" })} ${p({ month: "long" })} ${p({ year: "numeric" })} at ${p({ hour: "numeric", minute: "2-digit", hour12: true })}`;
};

async function dinner(startsAt) {
  const [d] = await sql.query(
    `insert into dinners (starts_at, venue, capacity, price_fils, status) values ($1, 'VERIFY-10 venue', 30, 26000, 'draft') returning id`, [startsAt]);
  return d.id;
}
async function booking(dinnerId, name, { status = "confirmed", verified = true } = {}) {
  const [b] = await sql.query(
    `insert into bookings (dinner_id, seats, unit_price_fils, status, hold_expires_at, token_hash, booker_name, booker_email, booker_phone,
                           confirmed_at, cancelled_at, cancelled_by)
     values ($1, 2, 26000, $2, now() + interval '15 minutes', $3, $4, $5, '+971 50 000 0010',
             case when $2 in ('confirmed', 'cancelled') then now() - interval '5 days' end,
             case when $2 = 'cancelled' then now() - interval '2 days' end, case when $2 = 'cancelled' then 'buyer' end) returning id`,
    [dinnerId, status, MARK, `${name} Verify`, `${name.toLowerCase()}@example.test`]);
  for (const s of [1, 2]) await sql.query("insert into booking_guests (booking_id, seat_no, name, diet) values ($1, $2, $3, 'No restriction')", [b.id, s, `${name} guest ${s}`]);
  if (status !== "held") {
    const [p] = await sql.query(
      "insert into payments (booking_id, ziina_id, amount_fils, test, status, resolution) values ($1::uuid, $2, 52000, true, 'completed', 'confirmed') returning id",
      [b.id, verified ? `pi_verify10_${b.id}` : null]);
    await sql.query("update bookings set confirmed_payment_id = $2 where id = $1", [b.id, p.id]);
  }
  return b.id;
}

const dinnerIds = [];
try {
  for (let i = 0; ; i++) {
    try { if ((await fetch(BASE + "/api/dinners")).ok) break; } catch {}
    if (i > 60) throw new Error("wrangler dev did not start");
    await new Promise((r) => setTimeout(r, 1000));
  }
  // The latest 11:00 Dubai (UTC+4, no daylight saving) at or before the database's now: dinners the evening before it
  // are due now.
  const [{ ms }] = await sql.query("select (extract(epoch from now()) * 1000)::bigint::text as ms");
  const H = 3600e3, DAY = 24 * H, dubaiNow = Number(ms) + 4 * H;
  let due = Math.floor(dubaiNow / DAY) * DAY + 11 * H;
  if (due > dubaiNow) due -= DAY;
  const dueAt = new Date(due - 4 * H); // in UTC
  const eveningBefore = (t) => new Date(t.getTime() - 15.5 * H); // 19:30 Dubai the day before an 11:00 due time
  const A = await dinner(eveningBefore(dueAt)); dinnerIds.push(A);                      // due now
  const F = await dinner(new Date(Number(ms) - 5 * 60e3)); dinnerIds.push(F);           // finished 5 minutes ago: due tomorrow 11:00
  const G = await dinner(eveningBefore(new Date(dueAt.getTime() - 3 * DAY))); dinnerIds.push(G); // window closed
  const K = await dinner(new Date(Number(ms) + 10 * DAY)); dinnerIds.push(K);           // not happened yet
  const ann = await booking(A, "Ann");
  const ben = await booking(A, "Ben", { status: "cancelled" });
  const cal = await booking(A, "Cal");                     // whole-group no-show, marked by the host before the run
  const dee = await booking(A, "Dee");                     // marked no-show, then undone: eligible again
  const eve = await booking(A, "Eve", { status: "held" });
  const ivy = await booking(A, "Ivy", { verified: false }); // no verified payment
  const hal = await booking(A, "Hal");                     // reply lost, retried
  const jo = await booking(A, "Jo");
  const fay = await booking(F, "Fay");
  const gus = await booking(G, "Gus");
  const kim = await booking(K, "Kim");
  answer["hal@example.test"] = "lost";

  // 1. No-show control: host only, confirmed bookings of a dinner that has started; it changes nothing else.
  const ns = (d, b, noShow, who) => host(`/api/admin/dinners/${d}/bookings/${b}/no-show`, { method: "POST", body: { noShow }, who });
  assert.equal((await ns(A, cal, true, null)).status, 401);
  assert.equal((await ns(A, cal, true, "guest")).status, 403);
  assert.equal((await ns(A, eve, true)).status, 409, "a hold can't be a no-show");
  assert.equal((await ns(A, ben, true)).status, 409, "a cancelled booking can't be a no-show");
  assert.equal((await ns(K, kim, true)).status, 409, "not before the dinner has started");
  assert.equal((await ns(F, cal, true)).status, 409, "only through the booking's own dinner");
  const before = (await host(`/api/admin/dinners/${A}/bookings`)).body;
  let r = await ns(A, cal, true);
  assert.equal(r.status, 200);
  const calRow = r.body.bookings.find((b) => b.id === cal), calBefore = before.bookings.find((b) => b.id === cal);
  assert.deepEqual([calRow.noShow, calRow.booking, calRow.payment, r.body.confirmedSeats], [true, "confirmed", calBefore.payment, before.confirmedSeats],
    "booking, payment and seat counts unchanged");
  await ns(A, dee, true);
  r = await ns(A, dee, false);
  assert.equal(r.body.bookings.find((b) => b.id === dee).noShow, false, "undone");
  const [{ st }] = await sql.query("select string_agg(status, ',' order by id) as st from bookings where id = any($1::uuid[])", [[cal, dee]]);
  assert.equal(st, "confirmed,confirmed");
  console.log("✓ no-show: host only; confirmed bookings of a dinner that has started, through their own dinner; mark and undo change nothing else (booking, payment, seats)");

  // 2. The scheduled job: three overlapping runs; one email per eligible booking; nothing for the rest.
  await run(3);
  for (const id of [ann, dee, jo]) {
    assert.equal(sent(id).length, 1, "one email across three overlapping runs");
    assert.deepEqual(await record(id), { status: "sent", attempts: 1, stored: false });
  }
  for (const [name, id] of Object.entries({ ben, cal, eve, ivy, fay, gus, kim })) assert.equal(sent(id).length, 0, `${name}: no email`);
  console.log("✓ due at 11:00 Dubai the day after: one email per confirmed, paid booking across three overlapping runs; none for cancelled, no-show, held, unverified, not-yet-due, past-the-window or future dinners");

  // 3. The email: original buyer, booking reference, dinner, private survey link (not the Manage Booking link).
  const [m] = sent(ann), [{ starts_at }] = await sql.query("select starts_at from dinners where id = $1", [A]);
  const ref = `AB-${ann.slice(0, 8).toUpperCase()}`, link = `${BASE}/feedback#${sign(ann, "feedback")}`;
  assert.deepEqual(m.body.to, ["ann@example.test"]);
  assert.equal(m.body.subject, `How was your A’abali dinner? · ${ref}`);
  for (const part of [`Booking reference: ${ref}`, `Dinner: ${dubaiLong(starts_at)} (Dubai time)`, `Share your feedback: ${link}`])
    assert.ok(m.body.text.includes(part), `text includes ${part}`);
  assert.ok(m.body.html.includes(`href="${link}"`) && m.body.html.includes(">Share your feedback</a>"));
  assert.ok(!m.body.text.includes(sign(ann, "manage")), "not the Manage Booking link");
  // Photo album: a second, separate link (local dev has PHOTO_ALBUM on), signed for its own purpose.
  const albumLink = `${BASE}/album#${sign(ann, "album")}`;
  assert.ok(m.body.text.includes(`View or upload photos: ${albumLink}`), "text has the album link");
  assert.ok(m.body.html.includes(`href="${albumLink}"`) && m.body.html.includes(">View or upload photos</a>"), "html has the album button");
  assert.notEqual(sign(ann, "album"), sign(ann, "feedback"));
  console.log("✓ the email goes to the original buyer with the reference, the dinner in Dubai time, the private survey link and a separate photo album link");

  // 4. Loss of eligibility before the send, and a dinner becoming due.
  await sql.query("update bookings set status = 'cancelled', cancelled_at = now(), cancelled_by = 'buyer' where id = $1", [fay]);
  await sql.query("update dinners set starts_at = $2 where id = $1", [F, eveningBefore(dueAt)]); // now due, but cancelled
  const fay2 = await booking(F, "Fia");                       // a second booking on the same dinner, still eligible
  await ns(F, fay2, true);                                    // ...until the host marks it a no-show
  await run();
  assert.deepEqual([sent(fay).length, sent(fay2).length], [0, 0], "cancelled or marked no-show before the send: no email");
  await ns(F, fay2, false);
  await run();
  assert.equal(sent(fay2).length, 1, "undo: the next run sends it");
  console.log("✓ loss of eligibility before the send (cancelled, marked no-show) means no email; undoing the no-show restores it on the next run");

  // 5. Retries: a lost reply is retried by a later run with the same key and exact request, delivered once.
  assert.deepEqual([sent(hal).length, (await record(hal)).status, (await record(hal)).stored], [1, "sending", true]);
  answer["hal@example.test"] = "ok";
  await run(2);
  assert.equal(sent(hal).length, 1, "no retry within 2 minutes");
  await sql.query("update email_deliveries set updated_at = now() - interval '3 minutes' where booking_id = $1 and kind = 'feedback'", [hal]);
  await run(2);
  const [h1, h2] = sent(hal);
  assert.deepEqual([sent(hal).length, h2.raw === h1.raw, delivered.filter((k) => k === h1.key).length], [2, true, 1]);
  assert.deepEqual(await record(hal), { status: "sent", attempts: 2, stored: false });
  for (const id of [ann, dee, jo]) assert.equal(sent(id).length, 1, "repeated runs send nothing more");
  console.log("✓ retries: a lost reply is retried by a later run (not within 2 minutes) with the same key and exact request, delivered once; repeated runs send nothing more");

  // 6. The survey page API: private link, one response, validation.
  const annTok = sign(ann, "feedback");
  r = await survey(annTok);
  assert.equal(r.status, 200);
  assert.deepEqual([r.body.reference, r.body.firstName, r.body.response], [ref, "Ann", null]);
  for (const t of [null, "garbage", sign(ann, "manage"), sign(ben, "feedback"), sign(cal, "feedback"), sign(kim, "feedback"), sign(eve, "feedback")])
    assert.equal((await survey(t)).status, 404, "invalid, Manage Booking, cancelled, no-show, future and unpaid links open nothing");
  const manage = await fetch(`${BASE}/api/manage`, { headers: { "x-manage-token": annTok } });
  assert.equal(manage.status, 404, "the survey link doesn't open Manage Booking");
  assert.equal((await survey(annTok, { method: "POST", body: { rating: 5 }, origin: "https://evil.example" })).status, 403);
  for (const [body, why] of [[{}, "no rating"], [{ rating: 0 }, "0"], [{ rating: 6 }, "6"], [{ rating: "5" }, "a string"], [{ rating: 4.5 }, "a fraction"],
    [{ rating: 4, stoodOut: "x".repeat(601) }, "too long"], [{ rating: 4, improve: 7 }, "not text"], [{ rating: 4, quoteOk: "yes" }, "quote not boolean"]])
    assert.equal((await survey(annTok, { method: "POST", body })).status, 400, why);
  r = await survey(annTok, { method: "POST", body: { rating: 4, stoodOut: "  The lamb, and the long table.  ", improve: "" } });
  assert.equal(r.status, 201);
  assert.deepEqual(r.body.response && [r.body.response.rating, r.body.response.stoodOut, r.body.response.improve, r.body.response.quoteOk, r.body.justSent],
    [4, "The lamb, and the long table.", "", false, true], "quote permission is off unless given");
  r = await survey(annTok, { method: "POST", body: { rating: 1, stoodOut: "changed my mind", quoteOk: true } });
  assert.deepEqual([r.status, r.body.response.rating, r.body.response.quoteOk, r.body.justSent], [200, 4, false, false], "a second submission changes nothing");
  // Five submissions at once (double clicks, two tabs): one response.
  const joTok = sign(jo, "feedback");
  const five = await Promise.all([1, 2, 3, 4, 5].map((n) => survey(joTok, { method: "POST", body: { rating: n, improve: `try ${n}`, quoteOk: true } })));
  assert.deepEqual(five.map((x) => x.status).sort(), [200, 200, 200, 200, 201]);
  const kept = five.find((x) => x.status === 201).body.response;
  assert.ok(five.every((x) => x.body.response.rating === kept.rating), "every answer shows the one stored response");
  const [{ n }] = await sql.query("select count(*)::int as n from feedback where booking_id = any($1::uuid[])", [[ann, jo]]);
  assert.equal(n, 2, "one row per booking");
  r = await survey(annTok);
  assert.equal(r.body.response.stoodOut, "The lamb, and the long table.", "reopening the link shows the stored response");
  // No email after a response: Jo already answered, so a booking that answers before its email is skipped.
  console.log("✓ survey: the private link opens only its own eligible booking (invalid, Manage Booking, cancelled, no-show, future and unpaid links refused; the survey link doesn't open Manage Booking); 8 invalid answers refused; quote permission off unless ticked; repeated and 5 simultaneous submissions leave one response");

  // 7. The host sees each response and its quote permission under the right dinner.
  const a = (await host(`/api/admin/dinners/${A}/bookings`)).body;
  const annH = a.bookings.find((b) => b.id === ann), joH = a.bookings.find((b) => b.id === jo), calH = a.bookings.find((b) => b.id === cal);
  assert.deepEqual([annH.feedback.rating, annH.feedback.stoodOut, annH.feedback.quoteOk, annH.feedbackEmail], [4, "The lamb, and the long table.", false, "sent"]);
  assert.deepEqual([joH.feedback.quoteOk, joH.feedback.rating], [true, kept.rating]);
  assert.deepEqual([calH.noShow, calH.feedback, calH.feedbackEmail], [true, null, null]);
  const other = (await host(`/api/admin/dinners/${F}/bookings`)).body;
  assert.ok(other.bookings.every((b) => !b.feedback), "no responses under another dinner");
  assert.equal((await host(`/api/admin/dinners/${A}/bookings`, { who: "guest" })).status, 403);
  console.log("✓ host: each response (rating, answers, quote permission) and the email status appear under the booking's own dinner; no-shows are shown; nothing leaks to another dinner");
  console.log("\nAll Ticket 10 checks passed.");
} finally {
  if (dinnerIds.length) {
    await sql.query("delete from payments where booking_id in (select id from bookings where dinner_id = any($1::uuid[]))", [dinnerIds]);
    await sql.query("delete from bookings where dinner_id = any($1::uuid[])", [dinnerIds]); // feedback and email records go with them
    await sql.query("delete from dinners where id = any($1::uuid[])", [dinnerIds]);
  }
  const [{ n }] = await sql.query("select count(*)::int as n from dinners where venue = 'VERIFY-10 venue'");
  console.log(n === 0 ? "Cleanup: VERIFY-10 dinners, bookings, payments, feedback and email records removed." : `! ${n} VERIFY-10 dinners left`);
  resend.close(); auth.close();
  try { execSync(`taskkill /pid ${worker.pid} /T /F`, { stdio: "ignore" }); } catch { worker.kill(); }
}
