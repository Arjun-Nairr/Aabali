// Ticket 07 checks: confirmation email delivery and the private Manage Booking link, against the real Worker
// (wrangler dev --test-scheduled) on the dev database, with a local stand-in for Resend's POST /emails, so no real
// email is sent and every provider answer can be forced. Creates one draft VERIFY-07 dinner with its own bookings
// and deletes only those afterwards. Usage: npm run verify:email
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createHmac, randomUUID } from "node:crypto";
import { spawn, execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { neon } from "@neondatabase/serverless";

const vars = Object.fromEntries(readFileSync(new URL("../.dev.vars", import.meta.url), "utf8")
  .split(/\r?\n/).filter((l) => /^\w+=/.test(l)).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).trim()]));
const sql = neon(vars.DATABASE_URL);
const SECRET = "verify-07-link-secret-not-used-anywhere-else";
const BASE = "http://127.0.0.1:8767";
const scope = `verify-07-${randomUUID()}`;

// Stand-in Resend. `answer[to]` picks the response per recipient; repeats of an idempotency key that was accepted
// return the first email's id without delivering again, as Resend does within 24 hours.
const requests = [], delivered = [], accepted = new Map(), answer = {};
const resend = createServer(async (req, res) => {
  let raw = "";
  for await (const c of req) raw += c;
  const body = JSON.parse(raw), key = req.headers["idempotency-key"];
  requests.push({ key, auth: req.headers.authorization, body, raw });
  await new Promise((r) => setTimeout(r, 800)); // slow enough for concurrent triggers to overlap
  res.setHeader("content-type", "application/json");
  const mode = answer[body.to[0]] ?? "ok";
  const prior = accepted.get(key);
  if (prior) {
    if (prior.raw !== raw) return res.writeHead(409).end(JSON.stringify({ name: "invalid_idempotent_request" }));
    return res.end(JSON.stringify({ id: prior.id }));
  }
  if (mode === "refuse") return res.writeHead(422).end(JSON.stringify({ name: "validation_error" }));
  const id = `email_${accepted.size + 1}`;
  accepted.set(key, { id, raw });
  delivered.push({ key, body });
  if (mode === "lost") return res.writeHead(503).end(JSON.stringify({ message: "Response lost after acceptance" }));
  res.end(JSON.stringify({ id }));
}).listen(8792, "127.0.0.1");

const worker = spawn("npx", ["wrangler", "dev", "--port", "8767", "--ip", "127.0.0.1", "--test-scheduled",
  "--var", "RESEND_API_URL:http://127.0.0.1:8792", "--var", "RESEND_API_KEY:verify-key",
  "--var", `MANAGE_LINK_SECRET:${SECRET}`, "--var", `SITE_URL:${BASE}`,
  "--var", `CONFIRMATION_TEST_SCOPE:${scope}`], { shell: true, stdio: "ignore" });

const sign = (id) => `${id}.${createHmac("sha256", SECRET).update(`manage:${id}`).digest("base64url")}`;
const manage = async (token, init = {}) => {
  const r = await fetch(`${BASE}/api/manage`, { ...init, headers: token == null ? {} : { "x-manage-token": token } });
  return { status: r.status, body: await r.json().catch(() => null), cache: r.headers.get("cache-control") };
};
const trigger = (n = 1) => Promise.all([...Array(n)].map(() => fetch(`${BASE}/cdn-cgi/handler/scheduled`).then((r) => r.text())));
const delivery = async (id) => (await sql.query("select status, attempts, provider_id, last_error from email_deliveries where booking_id = $1", [id]))[0];
const requestsFor = (id) => requests.filter((r) => r.key === `confirmation/${id}`);
let dinnerId;

// A booking on the test dinner; `verified` gives it a confirmed payment with a Ziina id, as settle() leaves it.
async function booking(email, { status = "confirmed", verified = true, guests = [{ name: "Test Guest" }], marker = scope } = {}) {
  const [b] = await sql.query(
    `insert into bookings (dinner_id, seats, unit_price_fils, status, hold_expires_at, token_hash, booker_name, booker_email, booker_phone, confirmed_at)
     values ($1, $2, 26000, $3, now() + interval '15 minutes', $6, $4, $5, '+971 50 000 0000', case when $3 = 'confirmed' then now() end)
     returning id`, [dinnerId, guests.length, status, guests[0].name, email, marker]);
  for (const [i, g] of guests.entries())
    await sql.query("insert into booking_guests (booking_id, seat_no, name, allergies, diet, notes) values ($1, $2, $3, $4, $5, $6)",
      [b.id, i + 1, g.name, g.allergies ?? [], g.diet ?? "No restriction", g.notes ?? ""]);
  const [p] = await sql.query(
    `insert into payments (booking_id, ziina_id, amount_fils, test, status, resolution) values ($1, $2, $3, true, 'completed', $4) returning id`,
    [b.id, verified ? `pi_verify07_${b.id}` : null, guests.length * 26000, status === "confirmed" ? "confirmed" : null]);
  if (status === "confirmed") await sql.query("update bookings set confirmed_payment_id = $2 where id = $1", [b.id, p.id]);
  return b.id;
}

try {
  for (let i = 0; ; i++) {
    try { if ((await fetch(BASE + "/api/dinners")).ok) break; } catch {}
    if (i > 60) throw new Error("wrangler dev did not start");
    await new Promise((r) => setTimeout(r, 1000));
  }
  [{ id: dinnerId }] = await sql.query(
    "insert into dinners (starts_at, venue, address, capacity, price_fils, arrival_details, status) values ('2031-07-05T19:30:00+04:00', 'VERIFY-07 venue', 'VERIFY-07 private street address', 12, 26000, 'VERIFY-07 arrival', 'draft') returning id");
  const a = await booking("a@example.test", { guests: [{ name: "Ana Verify", allergies: ["Nuts"], diet: "Vegetarian", notes: "Window seat" }, { name: "Ben Verify" }] });
  const b = await booking("b@example.test", { guests: [{ name: "Bea Verify" }] });
  const c = await booking("c@example.test", { guests: [{ name: "Cy Verify" }] });
  const fixtureLike = await booking("fixture@example.test", { verified: false }); // confirmed, but no verified Ziina payment
  const held = await booking("held@example.test", { status: "held" });
  const outside = await booking("outside@example.test", { marker: `${scope}-outside` });
  answer["b@example.test"] = "lost";   // accepted, but the Worker does not receive the acceptance
  answer["c@example.test"] = "refuse"; // refused outright: recorded as failed

  // 1. Three overlapping triggers send one confirmation per eligible booking, and nothing for the others.
  await trigger(3);
  assert.equal(requestsFor(a).length, 1, "booking A: one send request across three overlapping triggers");
  assert.equal(requestsFor(b).length, 1);
  assert.equal(requestsFor(c).length, 1);
  assert.equal(requestsFor(fixtureLike).length + requestsFor(held).length, 0, "no email without a verified payment or for a hold");
  assert.deepEqual(await delivery(a), { status: "sent", attempts: 1, provider_id: "email_1", last_error: null });
  assert.deepEqual([(await delivery(b)).status, (await delivery(b)).attempts], ["sending", 1], "503: outcome unknown, kept for a retry");
  assert.deepEqual([(await delivery(c)).status, (await delivery(c)).last_error], ["failed", "422: validation_error"]);
  assert.equal(await delivery(fixtureLike), undefined);
  assert.equal(requestsFor(outside).length, 0, "the scoped job leaves other confirmed bookings alone");
  assert.equal(await delivery(outside), undefined);
  console.log("✓ one confirmation per verified booking across three overlapping triggers; none without a verified payment or for a hold; Neon records sent, unknown and refused outcomes");

  // 2. The email: recipient, details, visible reference and the private link, authenticated and keyed per booking.
  const [ra] = requestsFor(a), ref = `AB-${a.slice(0, 8).toUpperCase()}`, link = `${BASE}/manage#${sign(a)}`;
  assert.equal(ra.auth, "Bearer verify-key");
  assert.deepEqual(ra.body.to, ["a@example.test"]);
  assert.equal(ra.body.subject, `Your A’abali booking is confirmed · ${ref}`);
  for (const part of [ref, "Saturday 5 July 2031 at 7:30 pm (Dubai time)", "VERIFY-07 venue", "2 seats", "Ana Verify, Ben Verify", "AED 520", `Manage your booking: ${link}`])
    assert.ok(ra.body.text.includes(part), `text includes ${part}`);
  assert.ok(ra.body.html.includes(`href="${link}"`) && ra.body.html.includes(ref), "HTML has the reference and the link");
  assert.ok(!ra.body.text.includes("VERIFY-07 arrival"), "arrival details wait for the reminder unless booked within 24 hours");
  assert.ok(!JSON.stringify(ra.body).includes("VERIFY-07 private"), "so does the exact address (Ticket 12)");
  assert.ok(!JSON.stringify(ra.body).includes("verify-07\""), "no hold token data");
  console.log("✓ the email has the dinner and booking details, the visible reference and the private Manage Booking link");

  // 3. Repeat triggers and retries never send a second email.
  await trigger(2);
  assert.equal(requestsFor(a).length, 1, "sent: never requested again");
  assert.equal(requestsFor(b).length + requestsFor(c).length, 2, "a retry waits 2 minutes after the last attempt");
  await sql.query("update dinners set venue = 'VERIFY-07 changed venue' where id = $1", [dinnerId]);
  await sql.query("update bookings set booker_email = 'corrected@example.test' where id = $1", [c]);
  await sql.query("update email_deliveries set updated_at = now() - interval '3 minutes' where booking_id = any($1::uuid[])", [[a, b, c]]);
  await trigger(2);
  assert.equal(requestsFor(a).length, 1, "still only once, even with its record backdated");
  assert.equal(requestsFor(b).length, 2, "B retried once");
  const [b1, b2] = requestsFor(b);
  assert.equal(b2.key, b1.key, "the retry reuses the idempotency key");
  assert.equal(b2.raw, b1.raw, "a dinner edit does not change the exact bytes used for an uncertain retry");
  assert.deepEqual([(await delivery(b)).status, (await delivery(b)).attempts], ["sent", 2]);
  assert.deepEqual(requestsFor(c)[1].body.to, ["corrected@example.test"], "a definite refusal permits a corrected recipient");
  const payloads = await sql.query("select request_body from email_deliveries where booking_id = any($1::uuid[])", [[a, b, c]]);
  assert.ok(payloads.every((row) => row.request_body === null), "accepted sends clear stored message bodies");
  assert.equal(delivered.filter((d) => d.key === `confirmation/${b}`).length, 1, "delivered once: the provider recognised the repeated key");
  assert.equal(delivered.filter((d) => d.key === `confirmation/${a}`).length, 1);
  await sql.query("update dinners set venue = 'VERIFY-07 venue' where id = $1", [dinnerId]);
  console.log("✓ repeated triggers send nothing more; a lost answer is retried with the same key and identical message, and is delivered once");

  // 4. The link opens its own booking only.
  const A = await manage(sign(a));
  assert.equal(A.status, 200);
  assert.equal(A.cache, "no-store");
  assert.deepEqual(A.body, {
    reference: ref, status: "confirmed", seats: 2, totalFils: 52000, startsAt: "2031-07-05T15:30:00.000Z", venue: "VERIFY-07 venue",
    address: "VERIFY-07 private street address", arrivalDetails: "VERIFY-07 arrival", booker: { name: "Ana Verify", email: "a@example.test", phone: "+971 50 000 0000" },
    guests: [{ seat: 1, name: "Ana Verify", allergies: ["Nuts"], diet: "Vegetarian", notes: "Window seat" },
      { seat: 2, name: "Ben Verify", allergies: [], diet: "No restriction", notes: "" }],
    // Ticket 08: the cancellation preview (test policy, 7 days before dinner); reading it changes nothing.
    cancellation: { eligible: true, cancelBy: "2031-06-28T15:30:00.000Z", seats: 2, refundFils: 52000, testPolicy: true },
  });
  assert.equal((await manage(sign(b))).body.booker.email, "b@example.test", "B's link opens B");
  console.log("✓ the private link opens its own booking (reference, dinner, arrival, booker and one row per guest), never cached");

  // 5. Invalid, altered and unrelated links get the same 404 and no booking data.
  const [idA, sigA] = sign(a).split("."), [idB, sigB] = sign(b).split(".");
  const flip = (s) => s.slice(0, 10) + (s[10] === "A" ? "B" : "A") + s.slice(11);
  const bad = {
    "no token": null, "empty": "", "id only": idA, "garbage": "not-a-link",
    "A's id with B's signature": `${idA}.${sigB}`, "B's id with A's signature": `${idB}.${sigA}`,
    "one character changed": `${idA}.${flip(sigA)}`, "upper-cased id": `${idA.toUpperCase()}.${sigA}`,
    "signed with another secret": `${idA}.${createHmac("sha256", "another-secret").update(`manage:${idA}`).digest("base64url")}`,
    "properly signed, but a hold": sign(held), "properly signed, but no such booking": sign("00000000-0000-4000-8000-000000000000"),
  };
  for (const [name, token] of Object.entries(bad)) {
    const r = await manage(token);
    assert.deepEqual([r.status, r.body], [404, { error: "This booking link isn’t valid." }], name);
  }
  assert.equal((await manage(sign(a), { method: "POST" })).status, 404, "nothing to change through this API");
  assert.equal((await fetch(`${BASE}/api/manage?reference=${ref}`)).status, 404, "no lookup by reference");
  console.log(`✓ ${Object.keys(bad).length} invalid, altered or unrelated links get the same 404 with no booking data; no lookup or change route`);

  // 6. The page exists only for link holders: not linked from public pages, not indexed, no sitemap entry.
  const page = await fetch(`${BASE}/manage`);
  const html = await page.text();
  assert.equal(page.status, 200);
  assert.ok(html.includes('content="noindex, nofollow"') && html.includes('name="referrer" content="no-referrer"'));
  for (const p of ["/", "/checkout.html", "/payment.html", "/home.js", "/checkout.js", "/payment.js", "/data.js"]) {
    const t = await (await fetch(BASE + p)).text();
    assert.ok(!/manage(\.html)?["#?/]/i.test(t) && !t.includes("/api/manage"), `${p} has no Manage Booking link`);
  }
  for (const p of ["/sitemap.xml", "/robots.txt"]) {
    const r = await fetch(BASE + p);
    assert.ok(r.status === 404 || !(await r.text()).includes("manage"), `${p} lists no Manage Booking page`);
  }
  console.log("✓ /manage is noindex and no-referrer, and is absent from public pages and scripts, sitemap and robots");
  console.log("\nAll Ticket 07 checks passed.");
} finally {
  if (dinnerId) {
    await sql.query("delete from payments where booking_id in (select id from bookings where dinner_id = $1)", [dinnerId]);
    await sql.query("delete from bookings where dinner_id = $1", [dinnerId]); // email_deliveries go with them (cascade)
    await sql.query("delete from dinners where id = $1", [dinnerId]);
  }
  const [{ n }] = await sql.query("select count(*)::int as n from dinners where venue = 'VERIFY-07 venue'");
  console.log(n === 0 ? "Cleanup: the VERIFY-07 dinner, its bookings, payments and delivery records are removed." : `! ${n} VERIFY-07 dinners left`);
  resend.close();
  try { execSync(`taskkill /pid ${worker.pid} /T /F`, { stdio: "ignore" }); } catch { worker.kill(); }
}
