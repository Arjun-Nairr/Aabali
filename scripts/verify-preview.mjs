// Preview blockers from the 27 Nov audit (#3 headers, #5 hold rate limit). Dev database, a local Worker on 8742 in
// public-preview mode, nothing emailed and nothing sent to Ziina. Creates one published VERIFY-PREVIEW dinner (2031)
// and deletes it and its holds afterwards. Usage: npm run verify:preview
//   1. Every page forbids framing and sniffing (public/_headers), and so does every API response; _headers isn't served.
//   2. Holds are limited per client address: 5 a minute, then 429 with a clear message; another address is unaffected;
//      loopback (local dev, checks, the owner test) is never limited.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { neon } from "@neondatabase/serverless";

const vars = Object.fromEntries(readFileSync(new URL("../.dev.vars", import.meta.url), "utf8")
  .split(/\r?\n/).filter((l) => /^\w+=/.test(l)).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).trim()]));
const sql = neon(vars.DATABASE_URL);
const BASE = "http://127.0.0.1:8742";
const worker = spawn("npx", ["wrangler", "dev", "--port", "8742", "--ip", "127.0.0.1", "--persist-to", ".wrangler/verify-preview",
  "--var", "PUBLIC_PREVIEW:true", "--var", "ZIINA_API_URL:http://127.0.0.1:9", "--var", "RESEND_API_URL:http://127.0.0.1:9",
  "--var", "NEON_AUTH_URL:http://127.0.0.1:9"], { shell: true, stdio: "ignore" });

let dinnerId;
try {
  for (let i = 0; ; i++) {
    try { if ((await fetch(BASE + "/api/config")).ok) break; } catch {}
    if (i > 60) throw new Error("wrangler dev did not start");
    await new Promise((r) => setTimeout(r, 1000));
  }

  // 1. Headers
  for (const page of ["/", "/checkout.html", "/payment.html", "/manage.html", "/feedback.html", "/admin/"]) {
    const h = (await fetch(BASE + page)).headers;
    assert.equal(h.get("x-frame-options"), "DENY", page);
    assert.match(h.get("content-security-policy") ?? "", /frame-ancestors 'none'/, page);
    assert.equal(h.get("x-content-type-options"), "nosniff", page);
    assert.equal(h.get("referrer-policy"), "same-origin", page);
  }
  for (const api of ["/api/dinners", "/api/config", "/api/admin/me", "/api/nope"]) {
    const h = (await fetch(BASE + api)).headers;
    assert.deepEqual([h.get("x-frame-options"), h.get("x-content-type-options"), h.get("cache-control")], ["DENY", "nosniff", "no-store"], api);
  }
  assert.notEqual((await fetch(BASE + "/_headers")).status, 200, "the _headers file itself is not served");
  console.log("✓ headers: every page and API response forbids framing (DENY, frame-ancestors 'none') and sniffing; _headers isn't served");

  // 2. Hold rate limit
  [{ id: dinnerId }] = await sql.query(`insert into dinners (starts_at, venue, address, capacity, price_fils, status)
    values ('2031-10-04T15:30:00Z', 'VERIFY-PREVIEW', 'VERIFY-PREVIEW address', 100, 25000, 'published') returning id`);
  const hold = (ip) => fetch(BASE + "/api/holds", { method: "POST", headers: { "content-type": "application/json", ...(ip ? { "cf-connecting-ip": ip } : {}) },
    body: JSON.stringify({ dinnerId, seats: 1 }) }).then(async (r) => ({ status: r.status, body: await r.json(), retry: r.headers.get("retry-after") }));
  const a = "203.0.113.7", b = "198.51.100.23";
  const first = [];
  for (let i = 0; i < 5; i++) first.push((await hold(a)).status);
  assert.deepEqual(first, [201, 201, 201, 201, 201], "five holds a minute are allowed");
  const sixth = await hold(a);
  assert.equal(sixth.status, 429);
  assert.match(sixth.body.error, /Too many seat holds/);
  assert.equal(sixth.retry, "60");
  assert.equal((await hold(b)).status, 201, "another address is unaffected");
  const local = [];
  for (let i = 0; i < 7; i++) local.push((await hold(null)).status);
  assert.ok(local.every((s) => s === 201), `loopback is never limited: ${local}`);
  const [{ n }] = await sql.query("select count(*)::int as n from bookings where dinner_id = $1", [dinnerId]);
  assert.equal(n, 13, "the refused hold created nothing");
  console.log("✓ hold rate limit: 5 a minute per address, then 429 'Too many seat holds…' (Retry-After 60) with no hold created; another address and loopback unaffected");
} finally {
  if (dinnerId) {
    await sql.query("delete from bookings where dinner_id = $1", [dinnerId]);
    await sql.query("delete from dinners where id = $1", [dinnerId]);
  }
  worker.kill();
  if (process.platform === "win32") spawn("taskkill", ["/pid", String(worker.pid), "/t", "/f"], { stdio: "ignore" });
}
