// Ticket 09 checks: the 24-hour reminder, sent by the real Worker's scheduled job (wrangler dev --test-scheduled) on the
// dev database, to a stand-in for Resend, so no real email is sent. Time is simulated by placing each dinner relative
// to the database clock (e.g. 25 hours ahead = not yet due) and moving it. Creates its own VERIFY-09 dinners and
// bookings (token_hash 'verify-09') and deletes only those afterwards. Usage: npm run verify:reminder
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createHmac } from "node:crypto";
import { spawn, execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { neon } from "@neondatabase/serverless";
import { sendConfirmation } from "../src/worker.js";

const vars = Object.fromEntries(readFileSync(new URL("../.dev.vars", import.meta.url), "utf8")
  .split(/\r?\n/).filter((l) => /^\w+=/.test(l)).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).trim()]));
const sql = neon(vars.DATABASE_URL);
const SECRET = "verify-09-link-secret-not-used-anywhere-else";
const BASE = "http://127.0.0.1:8789";
const MARK = "verify-09";

// Resend stand-in. A repeated key with the same bytes returns the first id without delivering again (409 if the bytes
// differ). answer[to] = "lost": accept, wait 2 s, then lose the reply (503).
const requests = [], delivered = [], accepted = new Map(), answer = {};
const resend = createServer(async (req, res) => {
  let raw = "";
  for await (const c of req) raw += c;
  const key = req.headers["idempotency-key"], body = JSON.parse(raw);
  requests.push({ key, body, raw });
  res.setHeader("content-type", "application/json");
  const mode = answer[body.to[0]] ?? "ok";
  await new Promise((r) => setTimeout(r, mode === "lost" ? 2000 : 600)); // slow enough for overlapping runs
  const prior = accepted.get(key);
  if (prior) return prior.raw === raw ? res.end(JSON.stringify({ id: prior.id })) : res.writeHead(409).end(JSON.stringify({ name: "invalid_idempotent_request" }));
  const id = `email_${accepted.size + 1}`;
  accepted.set(key, { id, raw });
  delivered.push(key);
  if (mode === "lost") return res.writeHead(503).end(JSON.stringify({ name: "service_unavailable" }));
  res.end(JSON.stringify({ id }));
}).listen(8783, "127.0.0.1");
const auth = createServer((req, res) => {
  const who = /fake=(\w+)/.exec(req.headers.cookie ?? "")?.[1];
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(who ? { user: { id: `verify-${who}`, email: `${who}@example.test` }, session: {} } : null));
}).listen(8784, "127.0.0.1");

const worker = spawn("npx", ["wrangler", "dev", "--port", "8789", "--ip", "127.0.0.1", "--test-scheduled",
  "--var", "RESEND_API_URL:http://127.0.0.1:8783", "--var", "RESEND_API_KEY:verify-key", "--var", `MANAGE_LINK_SECRET:${SECRET}`,
  "--var", `SITE_URL:${BASE}`, "--var", `REMINDER_TEST_SCOPE:${MARK}`, "--var", `REFUND_TEST_SCOPE:${MARK}`, "--var", "HOST_NOTIFY_EMAIL:host@example.test",
  "--var", "NEON_AUTH_URL:http://127.0.0.1:8784", "--var", "HOST_USER_IDS:verify-host"], { shell: true, stdio: "ignore" });

// Confirmations go through the Worker's own sendConfirmation() (run here, against the same stand-in).
const confirm = (id) => sendConfirmation(sql, { RESEND_API_KEY: "verify-key", RESEND_API_URL: "http://127.0.0.1:8783", SITE_URL: BASE,
  MANAGE_LINK_SECRET: SECRET }, id, MARK);
const conf = (id) => requests.filter((r) => r.key === `confirmation/${id}`);
const arrivalIncluded = async (id) => (await sql.query(
  "select arrival_included from email_deliveries where booking_id = $1 and kind = 'confirmation'", [id]))[0]?.arrival_included;
const sign = (id) => `${id}.${createHmac("sha256", SECRET).update(`manage:${id}`).digest("base64url")}`;
const run = (n = 1) => Promise.all([...Array(n)].map(() => fetch(`${BASE}/cdn-cgi/handler/scheduled`).then((r) => r.text())));
const sent = (id) => requests.filter((r) => r.key === `reminder/${id}`);
const record = async (id) => (await sql.query(
  "select status, attempts, request_body is not null as stored, last_error from email_deliveries where booking_id = $1 and kind = 'reminder'", [id]))[0];
const moveDinner = (id, startsIn) => sql.query("update dinners set starts_at = now() + $2::interval where id = (select dinner_id from bookings where id = $1)", [id, startsIn]);
const dubaiLong = (iso) => {
  const p = (o) => new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Dubai", ...o }).format(new Date(iso));
  return `${p({ weekday: "long" })} ${p({ day: "numeric" })} ${p({ month: "long" })} ${p({ year: "numeric" })} at ${p({ hour: "numeric", minute: "2-digit", hour12: true })}`;
};

// A dinner starting `startsIn` from now, with one booking. `bookedAgo`: how long before now it was confirmed.
async function booking(name, startsIn, { status = "confirmed", verified = true, bookedAgo = "3 days", address = "VERIFY-09 venue, Al Quds Street, Dubai",
  arrival = "Arrive from 7:15 pm. Parking: VERIFY-09 basement, level B1." } = {}) {
  const [d] = await sql.query(
    `insert into dinners (starts_at, venue, address, capacity, price_fils, arrival_details, status)
     values (now() + $1::interval, 'VERIFY-09 venue', $2, 12, 26000, $3, 'published') returning id`, [startsIn, address, arrival]);
  const [b] = await sql.query(
    `insert into bookings (dinner_id, seats, unit_price_fils, status, hold_expires_at, token_hash, booker_name, booker_email, booker_phone, confirmed_at)
     values ($1, 2, 26000, $2, now() + interval '15 minutes', $3, $4, $5, '+971 50 000 0009', case when $2 in ('confirmed', 'cancelled') then now() - $6::interval end)
     returning id`, [d.id, status, MARK, `${name} Verify`, `${name.toLowerCase()}@example.test`, bookedAgo]);
  for (const s of [1, 2]) await sql.query("insert into booking_guests (booking_id, seat_no, name, diet) values ($1, $2, $3, 'No restriction')", [b.id, s, `${name} guest ${s}`]);
  if (status !== "held") {
    const [p] = await sql.query(
      "insert into payments (booking_id, ziina_id, amount_fils, test, status, resolution) values ($1, $2, 52000, true, 'completed', 'confirmed') returning id",
      [b.id, verified ? `pi_verify09_${b.id}` : null]);
    await sql.query("update bookings set confirmed_payment_id = $2 where id = $1", [b.id, p.id]);
  }
  return b.id;
}

try {
  for (let i = 0; ; i++) {
    try { if ((await fetch(BASE + "/api/dinners")).ok) break; } catch {}
    if (i > 60) throw new Error("wrangler dev did not start");
    await new Promise((r) => setTimeout(r, 1000));
  }
  const early = await booking("Ana", "25 hours");                         // not due yet
  const due = await booking("Ben", "23 hours 50 minutes");                // due
  const edited = await booking("Cy", "23 hours 40 minutes");              // dinner edited before the run
  const cancelled = await booking("Dee", "23 hours", { status: "cancelled" });
  const cancelLate = await booking("Eli", "23 hours 30 minutes");         // cancelled after becoming due, before the run
  const held = await booking("Fay", "23 hours", { status: "held" });      // never confirmed
  const unverified = await booking("Gus", "23 hours", { verified: false }); // confirmed without a verified payment
  const late = await booking("Hal", "20 hours", { bookedAgo: "1 hour" }); // booked inside the 24-hour window
  const started = await booking("Ida", "-10 minutes");                    // dinner already started
  const noVenue = await booking("Jo", "23 hours", { address: "" });
  const lost = await booking("Kim", "23 hours 20 minutes");
  answer["kim@example.test"] = "lost";
  assert.equal(await confirm(late), "sent", "the late booking's confirmation is sent first");

  // Changes between "picked as due" and sending are what the job must respect: edit one dinner, cancel one booking.
  await sql.query(
    `update dinners set starts_at = now() + interval '22 hours', address = 'VERIFY-09 NEW venue, Jumeirah', arrival_details = 'Parking: VERIFY-09 NEW valet at the front'
     where id = (select dinner_id from bookings where id = $1)`, [edited]);
  await sql.query("update bookings set status = 'cancelled', cancelled_at = now() where id = $1", [cancelLate]);

  // 1. Three overlapping scheduled runs: one reminder per due booking, nothing for the rest.
  await run(3);
  for (const id of [due, edited]) {
    assert.equal(sent(id).length, 1, "one reminder across three overlapping runs");
    assert.deepEqual(await record(id), { status: "sent", attempts: 1, stored: false, last_error: null });
  }
  for (const [name, id] of Object.entries({ early, cancelled, cancelLate, held, unverified, late, started, noVenue }))
    assert.equal(sent(id).length, 0, `${name}: no reminder`);
  console.log("✓ three overlapping runs: one reminder for each due booking; none for not-yet-due, cancelled (before or after becoming due), unconfirmed, unverified, booked-late or started dinners");

  // 2. The reminder: original buyer, Dubai arrival time, exact address, arrival and parking, private link.
  const [r] = sent(due), [{ starts_at }] = await sql.query("select d.starts_at from dinners d join bookings b on b.dinner_id = d.id where b.id = $1", [due]);
  const ref = `AB-${due.slice(0, 8).toUpperCase()}`, link = `${BASE}/manage#${sign(due)}`;
  assert.deepEqual(r.body.to, ["ben@example.test"]);
  assert.equal(r.body.subject, `Your A’abali dinner · ${dubaiLong(starts_at)} · ${ref}`);
  for (const part of [`Booking reference: ${ref}`, `Dinner: ${dubaiLong(starts_at)} (Dubai time)`, "Address: VERIFY-09 venue, Al Quds Street, Dubai",
    "Arrival and parking: Arrive from 7:15 pm. Parking: VERIFY-09 basement, level B1.", "Guests: Ben guest 1, Ben guest 2", `Manage your booking: ${link}`])
    assert.ok(r.body.text.includes(part), `text includes ${part}`);
  assert.ok(r.body.html.includes(`href="${link}"`));
  assert.equal(new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Dubai", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(starts_at)),
    new Date(new Date(starts_at).getTime() + 4 * 3600e3).toISOString().slice(11, 16), "the arrival time shown is Dubai time (UTC+4)");
  const [e] = sent(edited), [{ starts_at: newStart }] = await sql.query("select d.starts_at from dinners d join bookings b on b.dinner_id = d.id where b.id = $1", [edited]);
  assert.ok(e.body.text.includes(`Dinner: ${dubaiLong(newStart)} (Dubai time)`) && e.body.text.includes("Address: VERIFY-09 NEW venue, Jumeirah")
    && e.body.text.includes("Arrival and parking: Parking: VERIFY-09 NEW valet at the front"), "the edited dinner's current time, address and parking");
  console.log("✓ the reminder goes to the original buyer with the arrival time in Dubai time, exact address, arrival and parking details and the private Manage Booking link; an edited dinner is sent as it is now");

  // 3. Before and after the due time.
  await run();
  assert.equal(sent(early).length, 0, "25 hours before: not yet");
  await moveDinner(early, "23 hours 59 minutes");
  await run();
  assert.equal(sent(early).length, 1, "just inside 24 hours: sent");
  console.log("✓ due time: nothing at 25 hours before dinner; sent on the first run inside 24 hours");

  // 4. A late booking got the arrival details in its confirmation instead (recorded with the delivery), so no reminder.
  assert.ok(conf(late)[0].body.text.includes("Arrive from 7:15 pm. Parking: VERIFY-09 basement, level B1."), "the sent confirmation carries the arrival details");
  assert.equal(await arrivalIncluded(late), true);
  await run();
  assert.equal(sent(late).length, 0);
  assert.ok(conf(late)[0].body.text.includes("Address: VERIFY-09 venue, Al Quds Street, Dubai") && conf(late)[0].body.text.includes("Venue: VERIFY-09 venue"), "the late confirmation carries the exact address");
  console.log("✓ a booking made inside 24 hours gets the arrival and parking details in its sent confirmation (recorded) and no reminder");

  // 5. Repeated runs send nothing more; a lost reply is retried safely by a later run.
  assert.deepEqual([sent(lost).length, (await record(lost)).status, (await record(lost)).stored], [1, "sending", true], "accepted, reply lost: kept for a retry");
  answer["kim@example.test"] = "ok";
  await run(2);
  assert.equal(sent(lost).length, 1, "no retry within 2 minutes");
  for (const id of [due, edited, early]) assert.equal(sent(id).length, 1, "nothing more once sent");
  await sql.query("update email_deliveries set updated_at = now() - interval '3 minutes' where booking_id = $1 and kind = 'reminder'", [lost]);
  await sql.query("update dinners set arrival_details = 'changed after the first attempt' where id = (select dinner_id from bookings where id = $1)", [lost]);
  await run(2);
  const [k1, k2] = sent(lost);
  assert.equal(sent(lost).length, 2);
  assert.deepEqual([k2.key, k2.raw], [k1.key, k1.raw], "same key and the exact first request, even after a dinner edit");
  assert.equal(delivered.filter((k) => k === k1.key).length, 1, "delivered once");
  assert.deepEqual(await record(lost), { status: "sent", attempts: 2, stored: false, last_error: null });
  console.log("✓ repeated and overlapping runs send nothing more; a lost reply is retried by a later run with the same key and exact request, delivered once, then the stored request is cleared");

  // 6. Missing address: held and flagged to the host, sent once a venue is added.
  const dinnerOf = async (id) => (await sql.query("select dinner_id from bookings where id = $1", [id]))[0].dinner_id;
  const host = async (id) => (await (await fetch(`${BASE}/api/admin/dinners/${await dinnerOf(id)}/bookings`, { headers: { cookie: "fake=host" } })).json());
  assert.equal((await host(noVenue)).remindersOnHold, 1, "flagged to the host");
  assert.equal(await record(noVenue), undefined, "nothing claimed while held");
  assert.equal((await host(due)).remindersOnHold, 0);
  // Ticket 12: a late booking on a dinner with no exact address: the confirmation can't carry it, so it says so and
  // the reminder is held with the others until the address is added.
  const lateNoAddr = await booking("Pia", "20 hours", { bookedAgo: "1 hour", address: "" });
  assert.equal(await confirm(lateNoAddr), "sent");
  assert.ok(conf(lateNoAddr)[0].body.text.includes("We’ll email the exact address and arrival details before dinner.") && !conf(lateNoAddr)[0].body.text.includes("Address:"));
  assert.equal(await arrivalIncluded(lateNoAddr), false);
  await run();
  assert.equal(sent(lateNoAddr).length, 0);
  assert.equal((await host(lateNoAddr)).remindersOnHold, 1, "flagged to the host");
  await sql.query("update dinners set address = 'VERIFY-09 venue added late' where id = any($1::uuid[])", [[await dinnerOf(noVenue), await dinnerOf(lateNoAddr)]]);
  await run();
  assert.equal(sent(noVenue).length, 1);
  assert.ok(sent(noVenue)[0].body.text.includes("Address: VERIFY-09 venue added late"));
  assert.equal((await host(noVenue)).remindersOnHold, 0);
  assert.ok(sent(lateNoAddr).length === 1 && sent(lateNoAddr)[0].body.text.includes("Address: VERIFY-09 venue added late"), "the late booking gets the reminder once the address is added");
  console.log("✓ no exact address: reminders (including a late booking whose confirmation couldn’t carry it) are held and shown to the host; they go out on the next run once the address is added");

  // 7. Rescheduled dinner. Booked 3 days ahead, the confirmation says details will follow; the host then moves dinner
  // to later today. The reminder still goes out, once, with the updated details.
  const moved = await booking("Lu", "3 days", { bookedAgo: "10 minutes" }); // booked now, dinner 3 days ahead
  assert.equal(await confirm(moved), "sent");
  assert.ok(conf(moved)[0].body.text.includes("Your reminder the day before dinner repeats them.") && !conf(moved)[0].body.text.includes("VERIFY-09 basement"));
  assert.equal(await arrivalIncluded(moved), false);
  // A confirmation retry: reply lost while booked early, retried after the move. The retry repeats the first request,
  // so the record keeps "not included" even though a fresh confirmation would now include the details.
  const retried = await booking("Noa", "3 days", { bookedAgo: "10 minutes" });
  answer["noa@example.test"] = "lost";
  assert.equal(await confirm(retried), "uncertain");
  answer["noa@example.test"] = "ok";
  // An older booking with no confirmation record, booked inside 24 hours: nothing establishes the details were sent.
  const noRecord = await booking("Ivy", "20 hours", { bookedAgo: "1 hour" });
  await sql.query(
    `update dinners set starts_at = now() + interval '6 hours', arrival_details = 'Parking: VERIFY-09 MOVED, use the side gate'
     where id in (select dinner_id from bookings where id = any($1::uuid[]))`, [[moved, retried]]);
  await sql.query("update email_deliveries set updated_at = now() - interval '3 minutes' where booking_id = $1 and kind = 'confirmation'", [retried]);
  assert.equal(await confirm(retried), "sent");
  assert.deepEqual([conf(retried).length, conf(retried)[1].raw], [2, conf(retried)[0].raw], "the retry repeats the first request");
  assert.equal(await arrivalIncluded(retried), false);
  // After the move both count as booked within 24 hours, so recalculating from the new time would skip them.
  assert.equal((await sql.query("select bool_and(d.starts_at - b.confirmed_at <= interval '24 hours') as late from bookings b join dinners d on d.id = b.dinner_id where b.id = any($1::uuid[])", [[moved, retried]]))[0].late, true);
  await run(3);
  await run();
  for (const id of [moved, retried, noRecord]) assert.equal(sent(id).length, 1, "exactly one reminder");
  for (const id of [moved, retried])
    assert.ok(sent(id)[0].body.text.includes("Arrival and parking: Parking: VERIFY-09 MOVED, use the side gate"), "the reminder carries the updated details");
  assert.equal(sent(late).length, 0, "still nothing for the late booking whose confirmation carried them");
  console.log("✓ rescheduled dinner: a confirmation that promised details later (sent, or retried after the move) gets exactly one reminder with the updated details; a booking with no confirmation record gets one too");
  console.log("\nAll Ticket 09 checks passed.");
} finally {
  const ids = (await sql.query("select distinct dinner_id from bookings where token_hash = $1", [MARK])).map((r) => r.dinner_id);
  await sql.query("delete from payments where booking_id in (select id from bookings where dinner_id = any($1::uuid[]))", [ids]);
  await sql.query("delete from bookings where dinner_id = any($1::uuid[])", [ids]); // email_deliveries go with them
  await sql.query("delete from dinners where id = any($1::uuid[])", [ids]);
  const [{ n }] = await sql.query("select count(*)::int as n from dinners where venue like 'VERIFY-09%' or arrival_details like '%VERIFY-09%'");
  console.log(n === 0 ? "Cleanup: VERIFY-09 dinners, bookings, payments and reminder records removed." : `! ${n} VERIFY-09 dinners left`);
  resend.close(); auth.close();
  try { execSync(`taskkill /pid ${worker.pid} /T /F`, { stdio: "ignore" }); } catch { worker.kill(); }
}
