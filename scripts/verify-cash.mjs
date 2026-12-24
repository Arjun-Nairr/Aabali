// Ticket 11 checks: Dinner cash (expenses and balance) against the real Worker (wrangler dev) and the dev database.
// Creates two VERIFY-11 draft dinners with bookings, payments and refunds whose totals are worked out by hand below,
// and deletes only those afterwards. Payments marked test = false here stand in for live ones (no money is involved).
// Usage: npm run verify:cash
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn, execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { neon } from "@neondatabase/serverless";

const vars = Object.fromEntries(readFileSync(new URL("../.dev.vars", import.meta.url), "utf8")
  .split(/\r?\n/).filter((l) => /^\w+=/.test(l)).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).trim()]));
const sql = neon(vars.DATABASE_URL);
const BASE = "http://127.0.0.1:8778";
const MARK = "verify-11";

// Neon Auth stand-in: cookie fake=host signs in the host, fake=guest a signed-in non-host.
const auth = createServer((req, res) => {
  const who = /fake=(\w+)/.exec(req.headers.cookie ?? "")?.[1];
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(who ? { user: { id: `verify-${who}`, email: `${who}@example.test` }, session: {} } : null));
}).listen(8779, "127.0.0.1");
const worker = spawn("npx", ["wrangler", "dev", "--port", "8778", "--ip", "127.0.0.1",
  "--var", "RESEND_API_KEY:none", "--var", "RESEND_API_URL:http://127.0.0.1:9", // no email leaves this machine
  "--var", "NEON_AUTH_URL:http://127.0.0.1:8779", "--var", "HOST_USER_IDS:verify-host"], { shell: true, stdio: "ignore" });

const call = async (path, { method = "GET", body, who = "host", origin = BASE } = {}) => {
  const r = await fetch(BASE + path, { method, body: body && JSON.stringify(body),
    headers: { "content-type": "application/json", origin, ...(who ? { cookie: `fake=${who}` } : {}) } });
  return { status: r.status, body: await r.json().catch(() => null) };
};
const cashOf = (d) => call(`/api/admin/dinners/${d}/cash`);
// Each new expense carries a new id (the dashboard's retry key); pass { id } to repeat a submission.
const add = (d, description, amount, { id = randomUUID(), ...opts } = {}) =>
  call(`/api/admin/dinners/${d}/expenses`, { method: "POST", body: { description, amount, id }, ...opts });

async function dinner(price) {
  const [d] = await sql.query(
    "insert into dinners (starts_at, venue, capacity, price_fils, status) values (now() + interval '40 days', 'VERIFY-11 venue', 20, $1, 'draft') returning id", [price]);
  return d.id;
}
// One booking with its payments and (optionally) a cancellation refund.
async function booking(dinnerId, seats, unit, { status = "confirmed", test = false, payStatus = "completed", extra = false,
  refund = null } = {}) {
  const [b] = await sql.query(
    `insert into bookings (dinner_id, seats, unit_price_fils, status, hold_expires_at, token_hash, booker_name, booker_email, confirmed_at, cancelled_at, cancelled_by)
     values ($1, $2, $3, $4, now() + interval '15 minutes', $5, 'Verify Cash', 'cash@example.test',
             case when $4 in ('confirmed', 'cancelled') then now() end, case when $4 = 'cancelled' then now() end,
             case when $4 = 'cancelled' then 'buyer' end) returning id`, [dinnerId, seats, unit, status, MARK]);
  const [p] = await sql.query(
    `insert into payments (booking_id, ziina_id, amount_fils, test, status, resolution)
     values ($1::uuid, 'pi_verify11_' || $1::text, $2, $3, $4, case when $4 = 'completed' then 'confirmed' end) returning id`,
    [b.id, seats * unit, test, payStatus]);
  if (status !== "held") await sql.query("update bookings set confirmed_payment_id = $2 where id = $1", [b.id, p.id]);
  if (extra) await sql.query(
    `insert into payments (booking_id, ziina_id, amount_fils, test, status, resolution, note)
     values ($1::uuid, 'pi_verify11_extra_' || $1::text, $2, $3, 'completed', 'refund_needed', 'Booking was already paid by another payment')`, [b.id, seats * unit, test]);
  if (refund) await sql.query(
    `insert into refunds (booking_id, payment_id, amount_fils, seats_released, status, simulated, completed_at)
     values ($1, $2, $3, $4, $5, false, case when $5 = 'completed' then now() end)`, [b.id, p.id, seats * unit, seats, refund]);
  return b.id;
}

const dinnerIds = [];
try {
  for (let i = 0; ; i++) {
    try { if ((await fetch(BASE + "/api/dinners")).ok) break; } catch {}
    if (i > 60) throw new Error("wrangler dev did not start");
    await new Promise((r) => setTimeout(r, 1000));
  }
  // Dinner A: booked at AED 260, now priced AED 300.
  const A = await dinner(26000); dinnerIds.push(A);
  await booking(A, 2, 26000);                                             // live, captured 520
  await booking(A, 1, 26000, { test: true });                             // test payment: excluded (260)
  await booking(A, 2, 26000, { status: "cancelled", refund: "completed" }); // live 520 captured, 520 refunded
  await booking(A, 1, 26000, { status: "cancelled", refund: "pending" });   // live 260, refund due: not deducted
  await booking(A, 1, 26000, { status: "cancelled", refund: "failed" });    // live 260, an old automatic refund that failed: due, not deducted
  await booking(A, 1, 26000, { status: "cancelled", refund: "pending" });   // live 260, another refund due
  await sql.query("update dinners set price_fils = 30000 where id = $1", [A]);
  await booking(A, 1, 30000, { extra: true });                            // live 300, plus an extra 300 owed back
  await booking(A, 2, 30000, { status: "held", payStatus: "requires_payment_instrument" }); // not captured
  // Dinner B: one live payment, priced AED 260 throughout.
  const B = await dinner(26000); dinnerIds.push(B);
  await booking(B, 1, 26000);

  // 1. Access: host only; same-origin writes; unknown dinners and expenses 404.
  assert.equal((await call(`/api/admin/dinners/${A}/cash`, { who: null })).status, 401);
  assert.equal((await call(`/api/admin/dinners/${A}/cash`, { who: "guest" })).status, 403);
  assert.equal((await add(A, "Produce", "450.50", { origin: "https://evil.example" })).status, 403);
  assert.equal((await cashOf("00000000-0000-4000-8000-000000000000")).status, 404);
  assert.equal((await add("00000000-0000-4000-8000-000000000000", "Produce", "10")).status, 404);
  console.log("✓ access: signed out 401, non-host 403, cross-site writes 403, unknown dinner 404");

  // 2. Totals from Neon before any expense.
  let a = (await cashOf(A)).body;
  assert.equal(a.priceFils, 30000);
  assert.deepEqual(a.bookedPrices, [{ unitPriceFils: 26000, seats: 2 }, { unitPriceFils: 30000, seats: 1 }], "booked unit prices of current real bookings (no test or cancelled ones), separate from today's price");
  assert.deepEqual([a.live.capturedFils, a.live.payments], [52000 + 52000 + 26000 + 26000 + 26000 + 30000 + 30000, 7]);
  assert.deepEqual(a.live.refunds, { completed: { fils: 52000, count: 1 }, due: { fils: 78000, count: 3 } });
  assert.deepEqual(a.live.owedBack, { fils: 30000, count: 1 });
  assert.equal(a.live.balanceFils, 242000 - 52000, "balance = captured − completed refunds (no expenses yet)");
  assert.deepEqual([a.test.capturedFils, a.test.payments, a.test.refunds.completed], [26000, 1, { fils: 0, count: 0 }]);
  console.log("✓ totals: captured AED 2,420 from 7 live payments (test payment and unpaid hold left out); completed refunds AED 520 only (refunds due not deducted; the extra AED 300 owed back shown); booked price AED 260 shown apart from today's AED 300");

  // 3. Expenses: validation, add, correct, remove; persisted in Neon.
  for (const [d, amt, why] of [["", "10", "empty description"], ["x".repeat(121), "10", "too long"], ["Produce", "abc", "not a number"],
    ["Produce", "0", "zero"], ["Produce", "-5", "negative"], ["Produce", "10.505", "three decimals"], ["Produce", "1000000.01", "over the cap"]])
    assert.equal((await add(A, d, amt)).status, 400, why);
  let r = await add(A, "  Produce, Al Aweer market  ", "450.50");
  assert.equal(r.status, 201);
  r = await add(A, "Venue hire", "1200");
  r = await add(A, "Wrong line", "99");
  a = r.body;
  assert.deepEqual(a.expenses.map((e) => [e.description, e.amountFils]), [["Produce, Al Aweer market", 45050], ["Venue hire", 120000], ["Wrong line", 9900]]);
  const [produce, , wrong] = a.expenses;
  r = await call(`/api/admin/dinners/${A}/expenses/${produce.id}`, { method: "PUT", body: { description: "Produce, Al Aweer market", amount: "475" } });
  assert.equal(r.status, 200);
  r = await call(`/api/admin/dinners/${A}/expenses/${wrong.id}`, { method: "DELETE" });
  assert.equal(r.status, 200);
  a = (await cashOf(A)).body; // read back fresh
  assert.deepEqual(a.expenses.map((e) => [e.description, e.amountFils]), [["Produce, Al Aweer market", 47500], ["Venue hire", 120000]]);
  assert.equal(a.live.expensesFils, 167500);
  assert.equal(a.live.balanceFils, 242000 - 52000 - 167500, "balance = captured − completed refunds − expenses");
  const stored = await sql.query("select description, amount_fils from expenses where dinner_id = $1 order by created_at", [A]);
  assert.deepEqual(stored.map((e) => [e.description, e.amount_fils]), [["Produce, Al Aweer market", 47500], ["Venue hire", 120000]]);
  console.log("✓ expenses: 7 invalid entries refused; add, correct (AED 450.50 → 475) and remove persist in Neon; balance AED 225.00 = 2,420 − 520 − 1,675");

  // 4. Isolation: dinner B is unaffected, and A's expenses can't be changed through B.
  await add(B, "Bread", "100");
  let b = (await cashOf(B)).body;
  assert.deepEqual([b.live.capturedFils, b.live.expensesFils, b.live.balanceFils, b.expenses.length], [26000, 10000, 16000, 1]);
  assert.deepEqual(b.bookedPrices, [{ unitPriceFils: 26000, seats: 1 }]);
  assert.equal((await call(`/api/admin/dinners/${B}/expenses/${produce.id}`, { method: "PUT", body: { description: "Hijack", amount: "1" } })).status, 404);
  assert.equal((await call(`/api/admin/dinners/${B}/expenses/${produce.id}`, { method: "DELETE" })).status, 404);
  a = (await cashOf(A)).body;
  assert.deepEqual([a.live.expensesFils, a.live.balanceFils], [167500, 22500], "dinner A unchanged");
  console.log("✓ isolation: dinner B has its own totals (AED 260 − 100 = 160); A's expense can't be corrected or removed through B");

  // 5. Live totals exclude test activity: turning A's live payments into test ones leaves only expenses.
  await sql.query("update payments set test = true where booking_id in (select id from bookings where dinner_id = $1)", [A]);
  a = (await cashOf(A)).body;
  assert.deepEqual([a.live.capturedFils, a.live.refunds.completed.fils, a.live.refunds.due.count, a.live.owedBack.count, a.live.balanceFils],
    [0, 0, 0, 0, -167500]);
  assert.deepEqual([a.test.capturedFils, a.test.payments, a.test.refunds.completed.fils], [242000 + 26000, 8, 52000]);
  console.log("✓ live totals leave out test payments and refunds on test payments; that activity is reported separately");
  // 6. Add is safe to retry: the same submission (same id) leaves one row, even sent three times at once and again
  // later; two intentional additions with identical details (new ids) are two rows. A mismatched retry is refused.
  const C = await dinner(26000); dinnerIds.push(C);
  const v0 = (await cashOf(C)).body.cashVersion;
  const sub = randomUUID();
  const sends = await Promise.all([...Array(3)].map(() => add(C, "Ice", "40", { id: sub })));
  assert.deepEqual(sends.map((x) => x.status).sort(), [200, 200, 201], "one insert; the repeats answer with the summary");
  r = await add(C, "Ice", "40", { id: sub }); // the retry after a lost answer
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.expenses.map((e) => [e.id, e.description, e.amountFils]), [[sub, "Ice", 4000]], "one row");
  r = await add(C, "Ice", "40"); // a second, intentional addition with the same details
  assert.equal(r.status, 201);
  assert.deepEqual(r.body.expenses.map((e) => [e.description, e.amountFils]), [["Ice", 4000], ["Ice", 4000]], "two rows");
  assert.equal((await add(C, "Ice", "45", { id: sub })).status, 409, "same id, different details: refused");
  assert.equal((await add(A, "Ice", "40", { id: sub })).status, 409, "an id from another dinner: refused");
  assert.equal((await add(C, "Ice", "40", { id: "not-a-uuid" })).status, 400);
  const rows = await sql.query("select description, amount_fils from expenses where dinner_id = any($1::uuid[]) and description = 'Ice'", [[A, C]]);
  assert.equal(rows.length, 2, "Neon has exactly the two intended rows");
  // Every expense write moves the version on; summaries carry it.
  const v1 = (await cashOf(C)).body.cashVersion;
  assert.ok(v1 > v0, "the version moves with writes");
  r = await call(`/api/admin/dinners/${C}/expenses/${sub}`, { method: "PUT", body: { description: "Ice", amount: "42" } });
  assert.ok(r.body.cashVersion > v1, "a correction answers with a newer version");
  console.log("✓ add is safe to retry: one submission sent 4 times (3 at once) is one row; two intentional identical additions are two rows; a retry with different details or from another dinner is refused; every write moves cashVersion on");

  // 7. A refund the host sends by hand counts only once she marks it; a test payment's never reaches the live totals.
  const D = await dinner(26000); dinnerIds.push(D);
  const liveB = await booking(D, 2, 26000, { status: "cancelled", refund: "pending" });
  const testB = await booking(D, 1, 26000, { status: "cancelled", refund: "pending", test: true });
  const mark = (id) => call(`/api/admin/dinners/${D}/bookings/${id}/refunded`, { method: "POST" });
  let c = (await cashOf(D)).body;
  assert.deepEqual([c.live.refunds.completed.fils, c.live.refunds.due.fils, c.live.balanceFils], [0, 52000, 52000], "due: not deducted");
  assert.equal((await mark(testB)).status, 200);
  c = (await cashOf(D)).body;
  assert.deepEqual([c.live.refunds.completed.fils, c.live.balanceFils, c.test.refunds.completed.fils], [0, 52000, 26000], "a test refund stays out of live totals");
  assert.deepEqual([(await mark(liveB)).status, (await mark(liveB)).status], [200, 200]);
  c = (await cashOf(D)).body;
  assert.deepEqual([c.live.refunds.completed, c.live.refunds.due.count, c.live.balanceFils], [{ fils: 52000, count: 1 }, 0, 0], "marked twice, deducted once");
  console.log("✓ a refund due is not deducted until the host marks it as refunded (once, however often she presses); a test payment's refund never reaches the live totals");

  // 8. A late or extra payment is deducted once the host marks it as refunded; a test one never reaches the live totals.
  const E = await dinner(26000); dinnerIds.push(E);
  await booking(E, 1, 26000, { extra: true });
  await booking(E, 1, 26000, { extra: true, test: true });
  let e = (await cashOf(E)).body;
  assert.deepEqual([e.live.capturedFils, e.live.owedBack.fils, e.live.balanceFils], [52000, 26000, 52000]);
  for (const x of (await call(`/api/admin/dinners/${E}/bookings`)).body.bookings)
    for (let i = 0; i < 2; i++) assert.equal((await call(`/api/admin/dinners/${E}/bookings/${x.id}/extra-refunded`, { method: "POST", body: { payments: x.refundsNeededIds } })).status, 200);
  e = (await cashOf(E)).body;
  assert.deepEqual([e.live.refunds.completed, e.live.owedBack.count, e.live.balanceFils, e.test.refunds.completed], [{ fils: 26000, count: 1 }, 0, 26000, { fils: 26000, count: 1 }]);
  console.log("✓ an extra payment is deducted once, when marked as refunded; a test one stays out of the live totals");

  console.log("\nAll Ticket 11 checks passed.");
} finally {
  if (dinnerIds.length) {
    await sql.query("delete from refunds where booking_id in (select id from bookings where dinner_id = any($1::uuid[]))", [dinnerIds]);
    await sql.query("delete from payments where booking_id in (select id from bookings where dinner_id = any($1::uuid[]))", [dinnerIds]);
    await sql.query("delete from bookings where dinner_id = any($1::uuid[])", [dinnerIds]);
    await sql.query("delete from dinners where id = any($1::uuid[])", [dinnerIds]); // expenses go with them
  }
  const [{ n }] = await sql.query("select count(*)::int as n from dinners where venue = 'VERIFY-11 venue'");
  console.log(n === 0 ? "Cleanup: VERIFY-11 dinners, bookings, payments, refunds and expenses removed." : `! ${n} VERIFY-11 dinners left`);
  auth.close();
  try { execSync(`taskkill /pid ${worker.pid} /T /F`, { stdio: "ignore" }); } catch { worker.kill(); }
}
