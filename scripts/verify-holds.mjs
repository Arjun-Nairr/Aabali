// Ticket 02 checks: seat holds against the real Worker (wrangler dev) and the Neon database in .dev.vars.
// Creates its own test dinners directly in the database and deletes only those (and their bookings) afterwards.
// Usage: npm run verify:holds
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn, execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { neon, Pool } from "@neondatabase/serverless";
import { validateDetails } from "../src/worker.js";

const vars = Object.fromEntries(readFileSync(new URL("../.dev.vars", import.meta.url), "utf8")
  .split(/\r?\n/).filter((l) => /^\w+=/.test(l)).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).trim()]));
const sql = neon(vars.DATABASE_URL);
const testDinnerIds = [];

// Validation of booking details (no network).
const booker = { name: "Sample Booker", email: "booker@example.test", phone: "+971 50 000 0000" };
const guest = (name, extra = {}) => ({ name, allergies: [], diet: "No restriction", notes: "", ...extra });
assert.match(validateDetails({ booker, guests: [guest("A")] }, 2).error, /each of the 2 seats/);
assert.match(validateDetails({ booker: { ...booker, email: "nope" }, guests: [guest("A")] }, 1).error, /email/);
assert.match(validateDetails({ booker: { ...booker, phone: "12" }, guests: [guest("A")] }, 1).error, /mobile/);
assert.match(validateDetails({ booker, guests: [guest("")] }, 1).error, /name for seat 1/);
assert.match(validateDetails({ booker, guests: [guest("A", { allergies: ["Peanut"] })] }, 1).error, /allergies for seat 1/);
assert.match(validateDetails({ booker, guests: [guest("A", { diet: "Carnivore" })] }, 1).error, /diet for seat 1/);
assert.equal(validateDetails({ booker, guests: [guest("A"), guest("B")] }, 2).guests.length, 2);
console.log("✓ details validation: guest count must match seats; email, phone, names, allergens and diets checked");

// Local stand-in for Neon Auth (cookie "fake=host" is the host) so host capacity edits can be tested.
const auth = createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(/fake=host/.test(req.headers.cookie ?? "") ? { user: { id: "verify-host", email: "host@example.test" }, session: {} } : null));
}).listen(8790, "127.0.0.1");

const BASE = "http://127.0.0.1:8799";
const worker = spawn("npx", ["wrangler", "dev", "--port", "8799", "--ip", "127.0.0.1",
  "--var", "NEON_AUTH_URL:http://127.0.0.1:8790", "--var", "HOST_USER_IDS:verify-host"], { shell: true, stdio: "ignore" });
const hostEdit = (dinnerId, values, publish) => fetch(`${BASE}/api/admin/dinners/${dinnerId}${publish === undefined ? "" : "/publish"}`, {
  method: publish === undefined ? "PUT" : "POST",
  headers: { "content-type": "application/json", origin: BASE, cookie: "fake=host" },
  body: JSON.stringify(publish === undefined ? values : { published: publish, dinner: values }),
});
const formValues = { date: "2031-03-01", time: "19:30", venue: "VERIFY-02 test dinner", price: "260", arrivalDetails: "" };
const capacityOf = async (id) => (await sql.query("select capacity from dinners where id = $1", [id]))[0].capacity;
const addConfirmed = async (dinnerId, seats) => (await sql.query(
  `insert into bookings (dinner_id, seats, unit_price_fils, status, hold_expires_at, token_hash)
   values ($1, $2, 26000, 'confirmed', now(), 'verify-confirmed') returning id`, [dinnerId, seats]))[0].id;
const post = (path, body, token) => fetch(BASE + path, {
  method: "POST", headers: { "content-type": "application/json", ...(token ? { "x-hold-token": token } : {}) }, body: JSON.stringify(body),
});
const hold = async (dinnerId, seats, replaces) => {
  const r = await post("/api/holds", { dinnerId, seats, replaces });
  return { status: r.status, body: await r.json() };
};
const putDetails = (h, body, token = h.token) => fetch(`${BASE}/api/holds/${h.id}/details`, {
  method: "PUT", headers: { "content-type": "application/json", "x-hold-token": token }, body: JSON.stringify(body),
});
const getHold = async (h, token = h.token) => {
  const r = await fetch(`${BASE}/api/holds/${h.id}`, { headers: { "x-hold-token": token } });
  return { status: r.status, body: await r.json() };
};
const seatsLeft = async (dinnerId) => (await (await fetch(`${BASE}/api/dinners`)).json()).find((d) => d.id === dinnerId)?.seatsLeft;
const heldSeats = async (dinnerId) => (await sql.query(
  "select coalesce(sum(seats), 0)::int n from bookings where dinner_id = $1 and status = 'held' and hold_expires_at > now()", [dinnerId]))[0].n;
const newDinner = async (capacity, price = 26000, status = "published", when = "2031-03-01T19:30:00+04:00") => {
  const [d] = await sql.query(
    "insert into dinners (starts_at, venue, capacity, price_fils, status) values ($1, 'VERIFY-02 test dinner', $2, $3, $4) returning id",
    [when, capacity, price, status]);
  testDinnerIds.push(d.id);
  return d.id;
};

try {
  for (let i = 0; ; i++) {
    try { if ((await fetch(BASE + "/api/dinners")).ok) break; } catch {}
    if (i > 60) throw new Error("wrangler dev did not start");
    await new Promise((r) => setTimeout(r, 1000));
  }

  // 1. Hold snapshots the price and reduces availability.
  const d1 = await newDinner(10, 26000);
  const h1 = await hold(d1, 2);
  assert.equal(h1.status, 201);
  assert.equal(h1.body.unitPriceFils, 26000);
  assert.equal(h1.body.totalFils, 52000);
  assert.ok(h1.body.secondsLeft > 890 && h1.body.secondsLeft <= 900, `hold should last 15 minutes, got ${h1.body.secondsLeft}s`);
  assert.equal(await seatsLeft(d1), 8);
  await sql.query("update dinners set price_fils = 30000 where id = $1", [d1]); // host changes the price afterwards
  assert.equal((await getHold(h1.body)).body.unitPriceFils, 26000, "existing hold keeps the price it was booked at");
  assert.equal((await hold(d1, 1)).body.unitPriceFils, 30000, "a new hold uses the new price");
  console.log("✓ a hold lasts 15 minutes, snapshots the AED price (kept after a price change) and reduces seats left");

  // 2. Limits: cap of 6, sold-out, draft and past dinners.
  assert.equal((await hold(d1, 7)).status, 400);
  assert.equal((await hold(d1, 0)).status, 400);
  const dSold = await newDinner(2);
  assert.equal((await hold(dSold, 2)).status, 201);
  const sold = await hold(dSold, 1);
  assert.equal(sold.status, 409);
  assert.equal(sold.body.error, "This dinner is sold out.");
  assert.equal((await hold(await newDinner(10, 26000, "draft"), 1)).status, 404);
  assert.equal((await hold(await newDinner(10, 26000, "published", "2020-01-04T19:30:00+04:00"), 1)).status, 404);
  console.log("✓ more than 6 seats, sold-out (409), draft (404) and past (404) dinners cannot be held");

  // 3. Race: 20 buyers request the last seat at the same moment.
  const dLast = await newDinner(1);
  const racers = await Promise.all(Array.from({ length: 20 }, () => hold(dLast, 1)));
  const winners = racers.filter((r) => r.status === 201).length;
  assert.equal(winners, 1, `exactly one buyer should get the last seat, got ${winners}`);
  assert.equal(racers.filter((r) => r.status === 409).length, 19);
  assert.equal(await heldSeats(dLast), 1);
  console.log("✓ 20 simultaneous buyers for the last seat: exactly 1 hold created, 19 refused, 1 seat held in Neon");

  // 4. Race: two buyers each want 2 of the last 3 seats, 10 rounds.
  const dPair = await newDinner(3);
  for (let round = 0; round < 10; round++) {
    await sql.query("delete from bookings where dinner_id = $1", [dPair]);
    const [a, b] = await Promise.all([hold(dPair, 2), hold(dPair, 2)]);
    assert.deepEqual([a.status, b.status].sort(), [201, 409], `round ${round}: one buyer must be refused`);
    assert.equal(await heldSeats(dPair), 2);
  }
  console.log("✓ 10 rounds of two buyers racing for 2 of 3 seats: never oversold (3 capacity, never more than 2 held)");

  // 5. Expiry releases the seats; the expired hold can no longer take details; checkout can restart.
  const dExp = await newDinner(1);
  const first = await hold(dExp, 1);
  assert.equal(first.status, 201);
  assert.equal((await hold(dExp, 1)).status, 409);
  await sql.query("update bookings set hold_expires_at = now() - interval '1 second' where id = $1", [first.body.id]); // 15 minutes pass
  assert.equal(await seatsLeft(dExp), 1, "expired hold releases capacity");
  assert.equal((await getHold(first.body)).body.status, "expired");
  assert.equal((await putDetails(first.body, { booker, guests: [guest("Late")] })).status, 410);
  const second = await hold(dExp, 1);
  assert.equal(second.status, 201, "a new buyer (or the same buyer restarting) can hold the released seat");
  assert.equal((await hold(dExp, 1)).status, 409);
  console.log("✓ an expired hold releases its seat, reads as expired, refuses details (410), and the seat can be held again");

  // 6. Changing the seat count: replaces the old hold only if the new one succeeds.
  const dChange = await newDinner(3);
  const two = await hold(dChange, 2);
  const three = await hold(dChange, 3, { id: two.body.id, token: two.body.token });
  assert.equal(three.status, 201, "2 → 3 seats works when the buyer's own 2 are counted as free");
  assert.equal((await getHold(two.body)).body.status, "released");
  assert.equal(await heldSeats(dChange), 3);
  const dKeep = await newDinner(3);
  const mine = await hold(dKeep, 2);
  assert.equal((await hold(dKeep, 1)).status, 201); // someone else takes the last seat
  const refused = await hold(dKeep, 3, { id: mine.body.id, token: mine.body.token });
  assert.equal(refused.status, 409);
  assert.equal((await getHold(mine.body)).body.status, "held", "a refused change keeps the buyer's existing hold");
  assert.equal(await heldSeats(dKeep), 3);
  const stolen = await hold(dKeep, 1, { id: mine.body.id, token: "wrong-token" });
  assert.equal(stolen.status, 409, "another buyer cannot free someone else's seats by naming their hold");
  console.log("✓ changing 2 → 3 seats releases the old hold only on success; a refused change keeps the original hold");

  // 7. Per-guest details: booker plus one block per seat; only the hold's token can read or write it.
  const dGuests = await newDinner(10);
  const g = (await hold(dGuests, 3)).body;
  const details = {
    booker,
    guests: [
      guest("Sample Guest One", { allergies: ["Nuts", "Sesame"], notes: "Severe nut allergy" }),
      guest("Sample Guest Two", { diet: "Vegetarian" }),
      guest("Sample Guest Three", { allergies: ["Gluten"], diet: "Halal only" }),
    ],
  };
  assert.equal((await putDetails(g, { booker, guests: details.guests.slice(0, 2) })).status, 400);
  assert.equal((await putDetails(g, details, "wrong-token")).status, 404);
  assert.equal((await getHold(g, "wrong-token")).status, 404);
  const saved = await putDetails(g, details);
  assert.equal(saved.status, 200);
  const echoed = await saved.json();
  const rows = await sql.query(
    "select seat_no, name, allergies, diet, notes from booking_guests where booking_id = $1 order by seat_no", [g.id]);
  // Review renders from the save response, so it must echo exactly what was stored.
  assert.deepEqual(echoed.guests.map((r) => [r.seat_no, r.name, r.allergies, r.diet, r.notes]),
    rows.map((r) => [r.seat_no, r.name, r.allergies, r.diet, r.notes]));
  assert.deepEqual(rows.map((r) => [r.seat_no, r.name, r.allergies, r.diet, r.notes]), [
    [1, "Sample Guest One", ["Nuts", "Sesame"], "No restriction", "Severe nut allergy"],
    [2, "Sample Guest Two", [], "Vegetarian", ""],
    [3, "Sample Guest Three", ["Gluten"], "Halal only", ""],
  ]);
  const [b] = await sql.query("select booker_name, booker_email, booker_phone from bookings where id = $1", [g.id]);
  assert.deepEqual({ ...b }, { booker_name: "Sample Booker", booker_email: "booker@example.test", booker_phone: "+971 50 000 0000" });
  // Re-saving replaces the blocks rather than duplicating them; the booker need not be a guest.
  assert.equal((await putDetails(g, { ...details, guests: details.guests.map((x, i) => ({ ...x, name: `Renamed ${i + 1}` })) })).status, 200);
  assert.equal((await sql.query("select count(*)::int n from booking_guests where booking_id = $1", [g.id]))[0].n, 3);
  console.log("✓ booker and 3 separate guest blocks saved in Neon (allergies, diet, notes per seat); save response echoes what was stored; wrong token 404; re-save replaces");

  // 8. Host capacity edits respect live holds and confirmed seats (Save and Publish), with clear errors.
  const dCap = await newDinner(4);
  assert.equal((await hold(dCap, 3)).status, 201);
  let r = await hostEdit(dCap, { ...formValues, capacity: 2 });
  assert.equal(r.status, 409);
  assert.match((await r.json()).error, /lower than the 3 seats already held or booked/);
  assert.equal(await capacityOf(dCap), 4, "refused Save must not change capacity");
  r = await hostEdit(dCap, { ...formValues, capacity: 2 }, true);
  assert.equal(r.status, 409, "Publish with a too-low capacity is refused too");
  assert.equal(await capacityOf(dCap), 4);
  assert.equal((await hostEdit(dCap, { ...formValues, capacity: 3 })).status, 200, "capacity equal to seats taken is allowed");
  assert.equal(await capacityOf(dCap), 3);
  const dConf = await newDinner(5);
  await addConfirmed(dConf, 2);
  assert.equal((await hostEdit(dConf, { ...formValues, capacity: 1 })).status, 409, "confirmed seats count against capacity edits");
  console.log("✓ Save and Publish refuse a capacity below live holds + confirmed seats (409, clear message); nothing changes");

  // 9. A host capacity cut racing a hold: never both succeed past capacity.
  const dRace = await newDinner(2);
  for (let round = 0; round < 10; round++) {
    await sql.query("delete from bookings where dinner_id = $1", [dRace]);
    await sql.query("update dinners set capacity = 2 where id = $1", [dRace]);
    const [edit, h] = await Promise.all([hostEdit(dRace, { ...formValues, capacity: 1 }), hold(dRace, 2)]);
    assert.ok([200, 409].includes(edit.status) && [201, 409].includes(h.status), `round ${round}: unexpected ${edit.status}/${h.status}`);
    assert.ok(!(edit.status === 200 && h.status === 201), `round ${round}: capacity cut and 2-seat hold both succeeded`);
    assert.ok((await heldSeats(dRace)) <= (await capacityOf(dRace)), `round ${round}: held seats exceed capacity`);
  }
  console.log("✓ 10 rounds of a host capacity cut racing a hold: never both succeed; held seats never exceed capacity");

  // 9b. Deterministic version of the dangerous interleaving: a hold transaction holds the dinner lock and has
  // inserted its hold; the host's capacity cut arrives while that lock is held; then the hold commits. The host
  // edit must wait and then see the committed hold (409), not succeed with a stale seat count.
  const dLock = await newDinner(2);
  const client = await new Pool({ connectionString: vars.DATABASE_URL }).connect();
  try {
    await client.query("begin");
    await client.query("select id from dinners where id = $1 for update", [dLock]);
    await client.query(
      `insert into bookings (dinner_id, seats, unit_price_fils, hold_expires_at, token_hash)
       values ($1, 2, 26000, now() + interval '15 minutes', 'verify-lock-test')`, [dLock]);
    const pendingEdit = hostEdit(dLock, { ...formValues, capacity: 1 });
    await new Promise((r) => setTimeout(r, 2500)); // the edit is now waiting on the lock
    await client.query("commit");
    r = await pendingEdit;
    assert.equal(r.status, 409, "capacity cut must see the hold that committed while it waited");
    assert.equal(await capacityOf(dLock), 2);
  } finally {
    client.release();
  }
  console.log("✓ capacity cut issued while a hold transaction holds the dinner lock waits, then sees the committed hold (409)");

  // 10. Confirmed seats always count during replacement.
  const dRep = await newDinner(3);
  const a = (await hold(dRep, 2)).body;
  await sql.query("update bookings set status = 'confirmed' where id = $1", [a.id]); // e.g. paid (Ticket 03)
  assert.equal((await hold(dRep, 3, { id: a.id, token: a.token })).status, 409, "naming a confirmed booking must not free its seats");
  assert.equal((await hold(dRep, 2, { id: a.id, token: a.token })).status, 409);
  assert.equal((await hold(dRep, 1, { id: a.id, token: a.token })).status, 201);
  assert.equal((await sql.query("select status from bookings where id = $1", [a.id]))[0].status, "confirmed",
    "replacement never releases a confirmed booking");
  const dOther = await newDinner(3);
  await addConfirmed(dOther, 2);
  const mine1 = (await hold(dOther, 1)).body;
  assert.equal((await hold(dOther, 2, { id: mine1.id, token: mine1.token })).status, 409, "other buyers' confirmed seats count");
  assert.equal((await getHold(mine1)).body.status, "held");
  console.log("✓ confirmed seats keep counting during replacement (own or others'); a confirmed booking is never released");

  console.log("\nAll Ticket 02 checks passed.");
} finally {
  // Delete only this run's dinners and their bookings; shut down the test server even if that fails.
  try {
    if (testDinnerIds.length) {
      await sql.query("delete from bookings where dinner_id = any($1::uuid[])", [testDinnerIds]);
      await sql.query("delete from dinners where id = any($1::uuid[])", [testDinnerIds]);
    }
    console.log(`Cleanup: removed the ${testDinnerIds.length} test dinner(s) created by this run and their bookings.`);
  } finally {
    auth.close();
    try { execSync(`taskkill /pid ${worker.pid} /T /F`, { stdio: "ignore" }); } catch { worker.kill(); }
  }
}
