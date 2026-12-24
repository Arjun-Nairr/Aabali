// Pre-launch fixes (24 Dec 2026). Calls the Worker's own handlers in this process against the Neon database in .dev.vars,
// with stand-ins for Ziina, Resend and Neon Auth, so it needs no port and no wrangler. Every record it makes belongs to
// its own dinners (venue below) and is deleted afterwards. Usage: npm run verify:prelaunch
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { neon } from "@neondatabase/serverless";
import worker, { network, deleteOldDetails, validateDetails } from "../src/worker.js";

const vars = Object.fromEntries(readFileSync(new URL("../.dev.vars", import.meta.url), "utf8")
  .split(/\r?\n/).filter((l) => /^\w+=/.test(l)).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).trim()]));
const sql = neon(vars.DATABASE_URL), VENUE = `VERIFY-PRELAUNCH ${Date.now()}`, SITE = "https://site.test";
const env = { DATABASE_URL: vars.DATABASE_URL, NEON_AUTH_URL: "https://auth.test", HOST_USER_IDS: "h", MANAGE_LINK_SECRET: "x".repeat(40), SITE_URL: SITE,
  ZIINA_TEST: "true", ZIINA_API_URL: "https://ziina.test", ZIINA_API_KEY: "k", ZIINA_WEBHOOK_SECRET: "s", RESEND_API_URL: "https://resend.test", RESEND_API_KEY: "k", HOST_NOTIFY_EMAIL: "host@example.test" };

const intents = new Map(), mails = [];
let ziinaDown = false, mailDown = false, authStatus = 200;
const real = globalThis.fetch;
globalThis.fetch = async (input, init = {}) => {
  const u = new URL(typeof input === "string" ? input : input.url), j = (b, status = 200) => new Response(JSON.stringify(b), { status });
  if (u.host === "auth.test") return j({ user: { id: "h", email: "host@example.test" } }, authStatus);
  if (u.host === "resend.test") {
    if (mailDown) return j({ name: "down" }, 503);
    mails.push({ key: init.headers["idempotency-key"], ...JSON.parse(init.body) });
    return j({ id: `m${mails.length}` });
  }
  if (u.host === "ziina.test") {
    if (ziinaDown) return j({}, 500);
    if (init.method === "POST") {
      const b = JSON.parse(init.body), i = { id: `pi_${crypto.randomUUID()}`, amount: b.amount, currency_code: "AED", status: "requires_payment_instrument", redirect_url: "https://pay.test/x", test: b.test };
      intents.set(i.id, i);
      return j(i);
    }
    return j(intents.get(decodeURIComponent(u.pathname.split("/").at(-1))) ?? {}, 200);
  }
  return real(input, init);
};
const waits = [], ctx = { waitUntil: (p) => waits.push(p) };
const call = async (path, { method = "GET", body, token, headers = {}, e = env } = {}) => {
  const r = await worker.fetch(new Request(SITE + path, { method, body: body && (typeof body === "string" ? body : JSON.stringify(body)),
    headers: { origin: SITE, cookie: "s=1", ...(token ? { "x-hold-token": token } : {}), ...headers } }), e, ctx);
  await Promise.all(waits.splice(0));
  return { status: r.status, body: await r.json().catch(() => null) };
};
const dinner = async ({ at = "now() + interval '40 days'", capacity = 24, status = "published" } = {}) =>
  (await sql.query(`insert into dinners (starts_at, venue, address, capacity, price_fils, status) values (${at}, $1, 'A', $2, 26000, $3) returning id, updated_at`, [VENUE, capacity, status]))[0].id;
const people = (n, email = "guest@example.test") => ({ booker: { name: "Sample Guest", email, phone: "+971 50 000 0000" },
  guests: Array.from({ length: n }, (_, i) => ({ name: `Guest ${i + 1}`, allergies: ["Nuts"], diet: "Vegan", notes: "kiwi" })) });
const hold = (dinnerId, seats, extra = {}, headers = {}) => call("/api/holds", { method: "POST", body: { dinnerId, seats, ...extra }, headers });
const held = async (dinnerId, seats = 1) => {
  const { status, body } = await hold(dinnerId, seats);
  assert.equal(status, 201);
  assert.equal((await call(`/api/holds/${body.id}/details`, { method: "PUT", token: body.token, body: people(seats) })).status, 200);
  return body;
};
const pay = (h, opts = {}) => call(`/api/holds/${h.id}/pay`, { method: "POST", token: h.token, ...opts });
const status = async (h, opts = {}) => (await call(`/api/holds/${h.id}/payment`, { token: h.token, ...opts })).body;
const intent = async (h) => intents.get((await sql.query("select ziina_id from payments where booking_id = $1 order by created_at desc limit 1", [h.id]))[0].ziina_id);
const expire = (h) => sql.query("update bookings set hold_expires_at = now() - interval '1 minute' where id = $1", [h.id]);
const row = async (id) => (await sql.query("select * from bookings where id = $1", [id]))[0];
const booked = async (dinnerId, seats = 1) => {
  const h = await held(dinnerId, seats);
  await pay(h);
  (await intent(h)).status = "completed";
  assert.equal((await status(h)).outcome, "confirmed");
  return h;
};
const sent = (h, kind) => mails.filter((m) => m.key.startsWith(`${kind}/${h.id}`));
const webhook = async (h) => {
  const raw = JSON.stringify({ event: "payment_intent.status.updated", data: { id: (await intent(h)).id } });
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode("s"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = Buffer.from(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(raw))).toString("hex");
  return call("/api/ziina/webhook", { method: "POST", body: raw, headers: { "x-hmac-signature": sig } });
};
const cleanup = async () => {
  const mine = "select b.id from bookings b join dinners d on d.id = b.dinner_id where d.venue like 'VERIFY-PRELAUNCH %' and d.venue = $1";
  await sql.transaction((tx) => [
    tx.query(`delete from refunds where booking_id in (${mine})`, [VENUE]), tx.query(`delete from payments where booking_id in (${mine})`, [VENUE]),
    tx.query(`delete from bookings where id in (${mine})`, [VENUE]), tx.query("delete from dinners where venue = $1", [VENUE])]);
};

const checks = {
  async "paid at the last second: never told it wasn't charged; an unread payment waits"() {
    const d = await dinner(), h = await held(d);
    await pay(h); await expire(h);
    let s = await status(h);
    assert.deepEqual([s.outcome, s.paymentOpen], ["expired", true], "the page keeps waiting on paymentOpen after Ziina's success return");
    ziinaDown = true;
    try {
      assert.equal((await status(h)).outcome, "pending");
      assert.equal((await webhook(h)).status, 503, "Ziina is asked to send the event again");
    } finally { ziinaDown = false; }
    (await intent(h)).status = "completed";
    assert.equal((await webhook(h)).status, 200);
    s = await status(h);
    assert.equal(s.outcome, "confirmed");
    const again = await pay(h);
    assert.deepEqual([again.status, again.body.paid], [409, true]);
    assert.equal((await call(`/api/holds/${h.id}`, { token: h.token })).body.paying, true);
  },
  async "paid but no seat: the host and the guest are each emailed once, and the receipt has a reference"() {
    const d = await dinner({ capacity: 1 }), h = await held(d);
    await pay(h); await expire(h); await booked(d);
    (await intent(h)).status = "completed";
    const s = await status(h);
    await webhook(h);
    assert.equal(s.outcome, "unconfirmed");
    assert.match(s.reference, /^AB-/);
    assert.equal(sent(h, "payment_owed_host").length, 1); assert.equal(sent(h, "payment_owed_guest").length, 1);
    assert.match(sent(h, "payment_owed_host")[0].text, /site\.test\/admin\//);
    assert.match(sent(h, "payment_owed_guest")[0].text, /don’t have seats/);
    assert.equal(sent(h, "confirmation").length, 0);
  },
  async "real payments on: a leftover test payment never confirms, and a new real one is started"() {
    const live = { ...env, ZIINA_TEST: "false", ZIINA_LIVE: "true" }, d = await dinner(), a = await held(d), b = await held(d);
    await pay(a); await pay(b);
    (await intent(a)).status = "completed";
    assert.equal((await status(a, { e: live })).outcome, "unconfirmed");
    assert.equal((await pay(b, { e: live })).status, 200);
    assert.equal((await intent(b)).test, false);
  },
  async "a dinner that moved, closed or started can't be paid for"() {
    const d = await dinner(), h = await held(d), shown = { startsAt: h.startsAt, venue: h.venue };
    assert.equal((await pay(h, { body: { ...shown, venue: "Old place" } })).body.dinner.venue, VENUE);
    assert.equal((await pay(h, { body: shown })).status, 200);
    await sql.query("update dinners set status = 'draft' where id = $1", [d]);
    assert.match((await pay(h, { body: shown })).body.error, /no longer open/);
    await sql.query("update dinners set status = 'published', starts_at = now() - interval '1 minute' where id = $1", [d]);
    assert.match((await pay(h)).body.error, /already started/);
  },
  async "one connection can't hold a whole dinner; IPv6 neighbours count as one"() {
    assert.equal(network("203.0.113.9"), "203.0.113.9");
    assert.equal(network("2001:db8:1:2:3:4:5:6"), "2001:db8:1:2::/64");
    assert.equal(network("2001:db8::7"), network("2001:0DB8:0:0:ffff::1"));
    const d = await dinner(), from = (n) => ({ "cf-connecting-ip": `2001:db8:9:9::${n}` });
    const one = await hold(d, 6, {}, from(1)), two = await hold(d, 2, {}, from(2)), three = await hold(d, 1, {}, from(3));
    assert.deepEqual([one.status, two.status, three.status], [201, 201, 429], "24 seats: a third (8) for one connection");
    assert.equal((await hold(d, 5, { replaces: [one.body.token] }, from(4))).status, 201, "changing your own hold still works");
    assert.equal((await hold(d, 6, {}, { "cf-connecting-ip": "203.0.113.9" })).status, 201);
    assert.ok(!(await row(one.body.id)).client_key.includes("2001"), "no address is stored");
  },
  async "a lost answer: the next try releases the unseen hold; the same request twice makes one hold"() {
    const d = await dinner({ capacity: 2 }), t1 = "a".repeat(32), t2 = "b".repeat(32);
    const lost = await hold(d, 2, { token: t1 });
    assert.equal((await hold(d, 2, { token: t1 })).body.id, lost.body.id);
    const next = await hold(d, 2, { token: t2, replaces: [t1] });
    assert.equal(next.status, 201);
    assert.equal((await row(lost.body.id)).status, "released");
    assert.equal((await hold(d, 1)).status, 409);
  },
  async "phone numbers as people type them"() {
    for (const phone of ["050.123.4567", "٠٥٠١٢٣٤٥٦٧", "\u202a+971\u00a050\u00a0123 4567\u202c"]) assert.ok(!validateDetails({ ...people(1), booker: { ...people(1).booker, phone } }, 1).error, phone);
    assert.ok(validateDetails({ ...people(1), booker: { ...people(1).booker, phone: "abc" } }, 1).error);
  },
  async "dinner edits: no reuse of a past dinner, a stale tab is refused, guests in checkout are counted"() {
    const old = await dinner(); await booked(old);
    await sql.query("update dinners set starts_at = now() - interval '9 days' where id = $1", [old]);
    const form = (extra = {}) => ({ date: "2031-05-01", time: "19:30", venue: VENUE, address: "A", capacity: 24, price: "260", arrivalDetails: "", ...extra });
    const put = (id, body) => call(`/api/admin/dinners/${id}`, { method: "PUT", body });
    assert.match((await put(old, form({ confirmed: true }))).body.error, /Create a new dinner/);
    const d = await dinner(); await held(d);
    const ask = await put(d, form());
    assert.equal(ask.body.needsConfirm, true); assert.match(ask.body.error, /1 guest in checkout/);
    const v = (await call("/api/admin/dinners")).body.find((x) => x.id === d).updatedAt;
    const ok = await put(d, form({ confirmed: true, updatedAt: v }));
    assert.equal(ok.status, 200);
    assert.equal((await put(d, form({ confirmed: true, updatedAt: v, price: "300" }))).body.stale, true);
    const menu = { confirmed: false, items: [{ name: "Rice" }] };
    assert.equal((await call(`/api/admin/dinners/${d}/menu`, { method: "PUT", body: { ...menu, updatedAt: v } })).body.stale, true);
    const saved = await call(`/api/admin/dinners/${d}/menu`, { method: "PUT", body: { ...menu, updatedAt: ok.body.updatedAt } });
    assert.deepEqual([saved.status, saved.body.menu.length], [200, 1]);
    assert.equal((await put(d, form({ confirmed: true, updatedAt: saved.body.updatedAt }))).status, 200, "the menu save hands on the new version");
  },
  async "new dinner saved twice is one dinner; only an unbooked draft can be deleted"() {
    const id = crypto.randomUUID(), body = { id, date: "2031-06-01", time: "19:30", venue: VENUE, capacity: 10, price: "2" };
    const post = (b) => call("/api/admin/dinners", { method: "POST", body: b });
    assert.equal((await post(body)).status, 201);
    assert.equal((await post({ ...body, capacity: 12 })).body.capacity, 12);
    assert.equal((await post({ ...body, price: "1.99" })).status, 400);
    const del = (x) => worker.fetch(new Request(`${SITE}/api/admin/dinners/${x}`, { method: "DELETE", headers: { origin: SITE, cookie: "s=1" } }), env, ctx).then((r) => r.status);
    assert.equal(await del(id), 204);
    const d = await dinner({ status: "draft" });
    await sql.query("insert into bookings (dinner_id, seats, unit_price_fils, hold_expires_at, token_hash) values ($1, 1, 26000, now(), 'x')", [d]);
    assert.equal(await del(d), 409);
    assert.equal(await del(await dinner()), 409);
  },
  async "host corrects details; a new email gets the confirmation and ends the old links; failed emails need the host"() {
    const d = await dinner(), h = await booked(d, 2), at = `/api/admin/dinners/${d}/bookings/${h.id}`;
    const linkOf = (m) => m.text.match(/manage#(\S+)/)[1], open = (t) => call("/api/manage", { headers: { "x-manage-token": t } });
    const old = linkOf(sent(h, "confirmation")[0]);
    assert.equal((await open(old)).status, 200);
    const fix = people(2); fix.guests[0].allergies = ["Egg"];
    assert.deepEqual((await call(`${at}/details`, { method: "PUT", body: fix })).body, { saved: true });
    assert.equal(sent(h, "confirmation").length, 1);
    assert.equal((await call(`${at}/details`, { method: "PUT", body: people(1) })).status, 400);
    assert.equal((await call(`${at}/details`, { method: "PUT", body: people(2, "right@example.test") })).body.email, "sent");
    const mail = sent(h, "confirmation");
    assert.deepEqual([mail.length, mail[1].to[0], mail[1].key], [2, "right@example.test", `confirmation/${h.id}/1`]);
    assert.equal((await open(old)).status, 404); assert.equal((await open(linkOf(mail[1]))).status, 200);
    assert.equal((await call(`${at}/resend`, { method: "POST" })).status, 200);
    const list = async () => (await call(`/api/admin/dinners/${d}/bookings`)).body.bookings.find((b) => b.id === h.id);
    assert.equal((await list()).attention, null);
    mailDown = true;
    try { assert.equal((await call(`${at}/resend`, { method: "POST" })).status, 502); } finally { mailDown = false; }
    await sql.query("update email_deliveries set created_at = now() - interval '2 hours' where booking_id = $1", [h.id]);
    const b = await list();
    assert.equal(b.missedEmail, true); assert.match(b.attention, /confirmation email hasn’t reached/);
    await sql.query("update dinners set starts_at = now() - interval '31 days' where id = $1", [d]);
    const late = (await open(linkOf(mail[1]))).body;
    assert.deepEqual([late.closed, late.booker, late.guests, late.address], [true, undefined, undefined, undefined]);
  },
  async "automatic delete: unfinished after 7 days, allergies after 90, paid bookings kept"() {
    const d = await dinner(), plain = await held(d), tried = await held(d), fresh = await held(d), paying = await held(d);
    await pay(tried); await pay(paying);
    await sql.query("update payments set status = 'pending' where booking_id = $1", [paying.id]);
    await sql.query("update bookings set hold_expires_at = now() - interval '8 days' where id = any($1)", [[plain.id, tried.id, paying.id]]);
    const aged = await dinner(), done = await booked(aged);
    await sql.query("update dinners set starts_at = now() - interval '91 days' where id = $1", [aged]);
    assert.deepEqual(await deleteOldDetails(sql, VENUE), { deleted: 1, cleared: 1, aged: 1 });
    const guests = async (h) => sql.query("select * from booking_guests where booking_id = $1", [h.id]);
    assert.equal(await row(plain.id), undefined);
    assert.deepEqual([(await row(tried.id)).booker_email, (await guests(tried)).length], [null, 0]);
    for (const h of [fresh, paying]) assert.deepEqual([!!(await row(h.id)).booker_email, (await guests(h)).length], [true, 1]);
    const [g] = await guests(done);
    assert.deepEqual([g.name, g.allergies, g.notes, (await row(done.id)).booker_email], ["Guest 1", [], "", "guest@example.test"]);
    assert.equal((await call(`/api/admin/dinners/${aged}/bookings`)).body.bookings[0].detailsDeleted, true);
    assert.deepEqual(await deleteOldDetails(sql, VENUE), { deleted: 0, cleared: 0, aged: 0 });
  },
  async "the scheduled job runs clean, and sends a paid-but-not-booked email that failed the first time"() {
    const d = await dinner(), h = await held(d);
    await pay(h);
    await call(`/api/holds/${h.id}`, { method: "DELETE", token: h.token });
    (await intent(h)).status = "completed";
    mailDown = true;
    try { await status(h); } finally { mailDown = false; }
    assert.equal(sent(h, "payment_owed_guest").length, 0);
    await sql.query("update email_deliveries set updated_at = now() - interval '3 minutes', attempts = 20 where booking_id = $1", [h.id]);
    const scope = (await row(h.id)).token_hash;
    await worker.scheduled({}, { ...env, PHOTO_ALBUM: "false", REFUND_TEST_SCOPE: scope, REMINDER_TEST_SCOPE: scope, CONFIRMATION_RETRY_VENUE: VENUE, AUTO_DELETE: "true", AUTO_DELETE_TEST_VENUE: VENUE });
    assert.deepEqual([sent(h, "payment_owed_guest").length, sent(h, "payment_owed_host").length], [1, 1]);
    await assert.rejects(worker.scheduled({}, { ...env, MANAGE_LINK_SECRET: "short", PHOTO_ALBUM: "false", REFUND_TEST_SCOPE: "none", REMINDER_TEST_SCOPE: "none", CONFIRMATION_RETRY_VENUE: "none" }), /linkSecret/);
  },
  async "sign-in service trouble isn't treated as signed out; sign-in is limited"() {
    const e = { ...env, HOLD_LIMITER: { limit: async ({ key }) => ({ success: key !== "signin:203.0.113.9" }) } };
    assert.equal((await call("/api/auth/sign-in/email", { method: "POST", body: {}, headers: { "cf-connecting-ip": "203.0.113.9" }, e })).status, 429);
  },
};
// Most checks have their own dinners and run together; those that switch a stand-in off run on their own.
const alone = [0, 9], names = Object.keys(checks);
let failed = 0;
const run = async (n) => { try { await checks[n](); console.log(`✓ ${n}`); } catch (e) { failed++; console.error(`✗ ${n}\n`, e); } };
try {
  await Promise.all(names.filter((_, i) => !alone.includes(i) && i !== 10 && i !== 11).map(run));
  for (const i of [...alone, 10, 11]) await run(names[i]);
  authStatus = 503;
  assert.equal((await call("/api/admin/me")).status, 500);
} finally { await cleanup(); console.log("Cleanup: this run's dinners and their records removed."); }
process.exit(failed ? 1 : 0);
