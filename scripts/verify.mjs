// Ticket 01 checks. Runs the real Worker (wrangler dev) against the Neon database in .dev.vars,
// with a local stand-in for Neon Auth so host / non-host / signed-out requests can be tested automatically.
// Usage: npm run verify
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn, execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { neon } from "@neondatabase/serverless";
import { validate } from "../src/worker.js";

// 1. Input validation (no network).
assert.equal(validate({ date: "2026-02-30", time: "19:30", capacity: 10, price: "260" }).error, "Date is not valid");
assert.match(validate({ date: "2026-12-12", time: "25:00", capacity: 10, price: "260" }).error, /Time/);
assert.match(validate({ date: "2026-12-12", time: "19:30", capacity: 0, price: "260" }).error, /Capacity/);
assert.match(validate({ date: "2026-12-12", time: "19:30", capacity: 10, price: "260.555" }).error, /Price/);
const ok = validate({ date: "2026-12-12", time: "19:30", capacity: "32", price: "260.50" });
assert.equal(ok.startsAt, "2026-12-12T15:30:00.000Z"); // 19:30 Dubai = 15:30 UTC
assert.equal(ok.priceFils, 26050);
console.log("✓ validation: impossible dates, bad time, capacity and price rejected; Dubai time and fils converted");

// 2. Fake Neon Auth: cookie "fake=host" is the host, "fake=guest" is a signed-in non-host.
const users = { host: { id: "verify-host", email: "host@example.test" }, guest: { id: "verify-guest", email: "guest@example.test" } };
const auth = createServer((req, res) => {
  const who = /fake=(\w+)/.exec(req.headers.cookie ?? "")?.[1];
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(users[who] ? { user: users[who], session: {} } : null));
}).listen(8790, "127.0.0.1");

const vars = Object.fromEntries(readFileSync(new URL("../.dev.vars", import.meta.url), "utf8")
  .split(/\r?\n/).filter((l) => /^\w+=/.test(l)).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).trim()]));
const sql = neon(vars.DATABASE_URL);
const TAG = "VERIFY-01 test dinner";
const createdIds = []; // only dinners this run created are deleted afterwards

const BASE = "http://127.0.0.1:8799";
const worker = spawn("npx", ["wrangler", "dev", "--port", "8799", "--ip", "127.0.0.1",
  "--var", "NEON_AUTH_URL:http://127.0.0.1:8790", "--var", "HOST_USER_IDS:verify-host"], { shell: true, stdio: "ignore" });

const call = (path, { as, method = "GET", body, origin = BASE } = {}) =>
  fetch(BASE + path, {
    method,
    headers: { "content-type": "application/json", origin, ...(as ? { cookie: `fake=${as}` } : {}) },
    body: body && JSON.stringify(body),
  });
const create = async (values) => {
  const r = await call("/api/admin/dinners", { as: "host", method: "POST", body: values });
  assert.equal(r.status, 201);
  const d = await r.json();
  createdIds.push(d.id);
  return d;
};
const publish = (id, body) => call(`/api/admin/dinners/${id}/publish`, { as: "host", method: "POST", body });
const publicList = async () => (await call("/api/dinners")).json();
const dbRow = async (id) => ({
  ...(await sql.query("select starts_at, venue, capacity, price_fils, arrival_details, status from dinners where id = $1", [id]))[0],
});
const dinner = { date: "2030-06-01", time: "20:00", venue: TAG, capacity: 18, price: "310", arrivalDetails: "Secret door code 1234" };

try {
  for (let i = 0; ; i++) {
    try { if ((await fetch(BASE + "/api/dinners")).ok) break; } catch {}
    if (i > 60) throw new Error("wrangler dev did not start");
    await new Promise((r) => setTimeout(r, 1000));
  }

  // Unauthenticated and non-host requests cannot change dinners.
  assert.equal((await call("/api/admin/dinners", { method: "POST", body: dinner })).status, 401);
  assert.equal((await call("/api/admin/dinners")).status, 401);
  assert.equal((await call("/api/admin/dinners", { as: "guest", method: "POST", body: dinner })).status, 403);
  const [anyDinner] = await sql.query("select id from dinners limit 1");
  if (anyDinner) {
    assert.equal((await call(`/api/admin/dinners/${anyDinner.id}/publish`, { method: "POST", body: { published: false } })).status, 401);
    assert.equal((await call(`/api/admin/dinners/${anyDinner.id}`, { as: "guest", method: "PUT", body: dinner })).status, 403);
  }
  assert.equal((await call("/api/admin/dinners", { as: "host", method: "POST", body: dinner, origin: "https://evil.example" })).status, 403);
  assert.equal((await sql.query("select count(*)::int n from dinners where venue = $1", [TAG]))[0].n, 0);
  console.log("✓ signed-out (401), non-host (403) and cross-site (403) requests cannot create, edit or publish; nothing was written");

  // Auth proxy: only the dashboard's routes are forwarded, and state-changing calls must be same-origin.
  const creds = { email: "x@example.test", password: "irrelevant-test-value" };
  for (const route of ["sign-in/email", "sign-up/email", "sign-out", "email-otp/request-password-reset", "email-otp/reset-password"])
    assert.equal((await call(`/api/auth/${route}`, { method: "POST", body: creds, origin: "https://evil.example" })).status, 403, route);
  assert.equal((await call("/api/auth/admin/list-users")).status, 404);
  assert.equal((await call("/api/auth/request-password-reset", { method: "POST", body: {} })).status, 404);
  assert.equal((await call("/api/auth/email-otp/send-verification-otp", { method: "POST", body: {} })).status, 404);
  assert.equal((await call("/api/auth/get-session", { method: "POST", body: {} })).status, 404);
  assert.equal((await call("/api/auth/get-session")).status, 200);
  console.log("✓ auth proxy: cross-site sign-in, sign-up, sign-out and password reset refused (403); unlisted routes refused (404); get-session forwarded");

  // The host can create a draft; drafts stay private.
  const created = await create(dinner);
  assert.equal(created.status, "draft");
  assert.ok(!(await publicList()).some((d) => d.id === created.id), "draft must not be public");
  console.log("✓ host created a dinner; it is a draft and absent from the public list");

  // Edited draft + Publish: the edited values are what gets saved and published, in one request.
  const edited = { ...dinner, date: "2030-06-08", time: "19:00", capacity: 22, price: "330", arrivalDetails: "Edited before publishing" };
  assert.equal((await publish(created.id, { published: true, dinner: edited })).status, 200);
  const shown = (await publicList()).find((d) => d.id === created.id);
  assert.ok(shown, "published dinner must be public");
  assert.equal(shown.startsAt, "2030-06-08T15:00:00.000Z");
  assert.equal(shown.priceFils, 33000);
  assert.equal(shown.capacity, 22);
  assert.equal(shown.arrivalDetails, undefined, "arrival details must stay private");
  assert.equal(shown.status, undefined);
  let row = await dbRow(created.id);
  assert.deepEqual([row.status, row.arrival_details], ["published", "Edited before publishing"]);
  console.log("✓ edited draft + Publish saves and publishes the edited values (8 Jun 19:00, AED 330, 22 seats); arrival details stay private");

  // A later Save is read back from Neon.
  assert.equal((await call(`/api/admin/dinners/${created.id}`, { as: "host", method: "PUT", body: { ...edited, capacity: 20, price: "320" } })).status, 200);
  row = await dbRow(created.id);
  assert.deepEqual([row.capacity, row.price_fils, row.status], [20, 32000, "published"]);
  console.log("✓ host edit saved in Neon (capacity 20, price 32000 fils), read back directly from the database");

  // Unpublish with an unsaved edit keeps the edit.
  assert.equal((await publish(created.id, { published: false, dinner: { ...edited, capacity: 19, price: "320" } })).status, 200);
  row = await dbRow(created.id);
  assert.deepEqual([row.capacity, row.status], [19, "draft"]);
  assert.ok(!(await publicList()).some((d) => d.id === created.id));
  console.log("✓ Unpublish with an unsaved edit keeps the edit (19 seats) and removes the dinner from the public list");

  // Past dinners cannot be published, whether stored in the past or edited into the past; nothing changes.
  const past = await create({ ...dinner, date: "2020-01-04" });
  let r = await publish(past.id, { published: true });
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /already passed/);
  assert.equal((await dbRow(past.id)).status, "draft");
  const before = await dbRow(created.id);
  r = await publish(created.id, { published: true, dinner: { ...edited, date: "2020-01-04" } });
  assert.equal(r.status, 400);
  assert.deepEqual(await dbRow(created.id), before, "a refused publish must not save its edits either");
  console.log("✓ publishing a past dinner (stored or edited into the past) is refused with a clear message; nothing changes");

  // A dinner without a venue can't be published, and a published one can't lose its venue.
  r = await publish(created.id, { published: true, dinner: { ...edited, venue: " " } });
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /venue/);
  assert.deepEqual(await dbRow(created.id), before);
  console.log("✓ publishing without a venue is refused; nothing changes");

  // Past published dinners and drafts never appear publicly.
  const pubIds = new Set((await publicList()).map((d) => d.id));
  const rows = await sql.query("select id, status, starts_at from dinners");
  for (const d of rows) if (d.status !== "published" || new Date(d.starts_at) <= Date.now()) assert.ok(!pubIds.has(d.id), `dinner ${d.id} must not be public`);
  console.log(`✓ public list excludes every draft and past dinner in the database (${rows.length} dinners checked)`);
  console.log("\nAll Ticket 01 checks passed.");
} finally {
  // Delete only this run's dinners; shut down both test servers even if that fails.
  try {
    if (createdIds.length) await sql.query("delete from dinners where id = any($1::uuid[])", [createdIds]);
    console.log(`Cleanup: removed the ${createdIds.length} dinner(s) created by this run.`);
  } finally {
    auth.close();
    try { execSync(`taskkill /pid ${worker.pid} /T /F`, { stdio: "ignore" }); } catch { worker.kill(); }
  }
}
