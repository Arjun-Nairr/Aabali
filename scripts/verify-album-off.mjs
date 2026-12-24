// Photo album checks that don't need the album table (local stand-ins for the database): the follow-up email carries
// the album link only when one is given; image types are read from their bytes; deployed bundles carry no R2 or test
// code; the scheduled job cleans up only where the album is on, touching only guest_photos (scoped to fixture dinners
// when asked); the deployed Worker always uses the site-wide storage pool, even with the checks' variables set, while
// the checks' own entry scopes it; and the Worker with PHOTO_ALBUM "false" (as production runs it) keeps the album off and
// the host's photo library working, whatever shape the table has.
// Read-only against the dev database. Usage: npm run verify:album-off
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn, execSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { readFileSync, readdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { neon } from "@neondatabase/serverless";
import * as app from "../src/worker.js";
import testEntry from "./album-test-worker.js";
const { feedbackEmail, sniffImage, cleanupGuestPhotos } = app;

const vars = Object.fromEntries(readFileSync(new URL("../.dev.vars", import.meta.url), "utf8")
  .split(/\r?\n/).filter((l) => /^\w+=/.test(l)).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).trim()]));
const [{ table }] = await neon(vars.DATABASE_URL).query("select to_regclass('public.guest_photos') is not null as table");
const PORT = 8768, BASE = `http://127.0.0.1:${PORT}`;
if (execSync("netstat -ano", { encoding: "utf8" }).split(/\r?\n/).some((l) => /127\.0\.0\.1:(8768|8769) .*LISTENING/.test(l))) {
  console.error("Port 8768 or 8769 is already in use, perhaps by an interrupted run. Stop it and try again.");
  process.exit(1);
}
const auth = createServer((req, res) => {
  const who = /fake=(\w+)/.exec(req.headers.cookie ?? "")?.[1];
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(who ? { user: { id: `verify-${who}`, email: `${who}@example.test` }, session: {} } : null));
}).listen(8769, "127.0.0.1");
// The preview environment with the album switched off, as production has it (the preview itself has it on).
const worker = spawn("npx", ["wrangler", "dev", "--env", "preview", "--port", String(PORT), "--ip", "127.0.0.1",
  "--var", "NEON_AUTH_URL:http://127.0.0.1:8769", "--var", "HOST_USER_IDS:verify-host", "--var", "PHOTO_ALBUM:false"], { shell: true, stdio: "ignore" });
const get = async (path, who) => {
  const r = await fetch(BASE + path, { headers: who ? { cookie: `fake=${who}` } : {} });
  return { status: r.status, body: await r.json().catch(() => null) };
};
// A stand-in for Neon's HTTP endpoint: answers every query with no rows and records it. Nothing reaches Neon, Ziina
// or Resend while it is in place.
// `rowsFor` (optional) gives rows for a query, as plain objects of text values.
const standInFetch = async (calls, run, rowsFor = () => []) => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url?.url ?? url), body = init?.body ? JSON.parse(init.body) : null;
    calls.push({ host: new URL(u).host, queries: body?.queries ?? (body?.query ? [body] : []) });
    const result = (q) => {
      const rows = rowsFor(q.query), names = Object.keys(rows[0] ?? {});
      return { fields: names.map((name) => ({ name, dataTypeID: 25 })), rows: rows.map((r) => names.map((n) => r[n])), rowCount: rows.length, command: "SELECT" };
    };
    return new Response(JSON.stringify(body?.queries ? { results: body.queries.map(result) } : result(body)), { headers: { "content-type": "application/json" } });
  };
  try { return await run(); } finally { globalThis.fetch = realFetch; }
};
const queries = (calls) => calls.flatMap((c) => c.queries);
const ENV = { DATABASE_URL: "postgresql://u:p@ep-standin.example.test/neondb", RESEND_API_KEY: "k", SITE_URL: "https://x.test",
  ZIINA_API_KEY: "k", ZIINA_TEST: "true", MANAGE_LINK_SECRET: "x".repeat(40) };

let ok = false;
try {
  // 1. Pure functions: email link and type sniffing.
  const b = { id: "1b4e28ba-2fa1-11d2-883f-0016d3cca427", booker_name: "Sara Test", starts_at: "2026-11-26T15:30:00Z" };
  const without = feedbackEmail(b, "https://x.test/feedback#t"), withAlbum = feedbackEmail(b, "https://x.test/feedback#t", "https://x.test/album#a");
  assert.ok(!/album/i.test(without.text + without.html), "no album link without one");
  assert.ok(withAlbum.text.includes("View or upload photos: https://x.test/album#a") && withAlbum.html.includes('href="https://x.test/album#a"'));
  assert.ok(withAlbum.text.includes("Share your feedback: https://x.test/feedback#t"), "the survey link stays");
  assert.ok(/one photo/.test(withAlbum.text) && /30 days/.test(withAlbum.text), "the note describes one photo for 30 days");
  const bytes = (...parts) => Uint8Array.from(Buffer.concat(parts.map((p) => (typeof p === "string" ? Buffer.from(p, "latin1") : Buffer.from(p)))));
  assert.equal(sniffImage(bytes([0xff, 0xd8, 0xff, 0xe0])), "image/jpeg");
  assert.equal(sniffImage(bytes([0x89], "PNG\r\n")), "image/png");
  assert.equal(sniffImage(bytes("RIFF", [0, 0, 0, 0], "WEBP")), "image/webp");
  assert.equal(sniffImage(bytes([0, 0, 0, 24], "ftypheic")), "heic");
  assert.equal(sniffImage(bytes("<svg xmlns=")), null);
  assert.equal(sniffImage(bytes("GIF89a")), null);
  console.log("✓ the follow-up email has the album button only when given an album link, beside the survey link, and says one photo for 30 days; types come from the file's bytes (JPEG, PNG, WebP; HEIC named; SVG and GIF refused)");

  // 2. Deployed bundles carry no R2 or test code: the preview and production Workers, built as a deploy builds them.
  const MARKERS = ["PHOTO_BUCKET", "photoKey", "guest_photo_attempts", "__test-objects", "__test-delete", "x-test-", "ALBUM_TEST_SCOPE", "album-test-worker"];
  for (const env of ["preview", "production"]) {
    const out = mkdtempSync(join(tmpdir(), "aabali-bundle-"));
    try {
      execSync(`npx wrangler deploy --dry-run --env ${env} --outdir "${out}"`, { stdio: "ignore" });
      const code = readdirSync(out).filter((f) => f.endsWith(".js")).map((f) => readFileSync(join(out, f), "utf8")).join("\n");
      assert.ok(code.includes("guest_photos") && code.includes("pg_advisory_xact_lock"), `the ${env} bundle is the real Worker`);
      assert.deepEqual(MARKERS.filter((m) => code.includes(m)), [], `the ${env} bundle has no R2 or test code`);
    } finally { rmSync(out, { recursive: true, force: true }); }
  }
  const config = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");
  assert.ok(!/r2_buckets|PHOTO_BUCKET/.test(config), "no bucket binding in any environment");
  console.log("✓ the preview and production bundles contain no R2, attempt-table or test code, and no environment binds a bucket");

  // 3. Cleanup. The scheduled job deletes expired photos only where the album is on, with one statement on guest_photos
  // alone (image and record are one row); bookings, payments, dinners and the homepage album are never touched. With a
  // scope (checks only) it is limited to those dinners.
  const job = async (extra) => { const calls = []; await standInFetch(calls, () => app.default.scheduled({}, { ...ENV, ...extra })); return queries(calls); };
  const on = await job({ PHOTO_ALBUM: "true" }), off = await job({});
  const photoQ = (qs) => qs.filter((q) => /guest_photos/.test(q.query));
  assert.equal(photoQ(off).length, 0, "album off: the job never touches guest_photos");
  assert.equal(photoQ(on).length, 2, "album on: two cleanup statements");
  assert.match(photoQ(on)[0].query, /^delete from guest_photos g using dinners d where .*uploaded_at <= now\(\) - interval '30 days' and now\(\) >= \(\(date_trunc.*interval '31 days'\).* returning g\.id$/s, "records go once the upload window has closed");
  assert.match(photoQ(on)[1].query, /^update guest_photos g set data = null, bytes = 0\s+where .*uploaded_at <= now\(\) - interval '30 days' and g\.data is not null returning g\.id$/s, "before that, only the image goes");
  assert.ok(photoQ(on).every((q) => q.params[0] === null), "unscoped in the real job");
  const scoped = [];
  const res = await standInFetch(scoped, () => cleanupGuestPhotos(neon(ENV.DATABASE_URL), "VERIFY-ALBUM-x"));
  assert.deepEqual([res, queries(scoped).length, queries(scoped).map((q) => q.params[0])], [{ removed: 0, emptied: 0 }, 2, ["VERIFY-ALBUM-x", "VERIFY-ALBUM-x"]]);
  assert.ok(!queries(scoped).some((q) => /\b(bookings|payments|album_photos|photo_permissions)\b/.test(q.query.replace(/using dinners d|select id from dinners/g, ""))), "only guest_photos rows are changed");
  console.log("✓ cleanup (stand-in database): with the album on, the scheduled job deletes the image of a photo 30 days after upload and its record once the dinner's upload window has closed, in one transaction on guest_photos only; with it off, nothing; a scope limits it to fixture dinners");

  // 3b. The storage pool. The deployed Worker always limits and cleans up the whole site (scope null, 100 MB), even
  // with every test variable set; only the checks' own entry passes a fixture pool. A stand-in database answers as an
  // eligible booking would.
  const bookingId = "1b4e28ba-2fa1-11d2-883f-0016d3cca427";
  const token = `${bookingId}.${createHmac("sha256", ENV.MANAGE_LINK_SECRET).update(`album:${bookingId}`).digest("base64url")}`;
  const rowsFor = (q) => /join payments p on p.id = b.confirmed_payment_id\s+where b.id = \$1/.test(q)
    ? [{ id: bookingId, dinner_id: "2c74a5b2-e629-482f-b310-bf4e24708d6c", seats: "1", starts_at: new Date().toISOString(), uploads_close: new Date(Date.now() + 864e5).toISOString(),
        viewing_close: new Date(Date.now() + 2 * 864e5).toISOString(), uploads_open: "t", viewing_open: "t" }]
    : /select id, link_version from bookings/.test(q) ? [{ id: bookingId, link_version: null }] : /as used/.test(q) ? [{ used: "0" }] : /as room/.test(q) ? [{ room: "104857600" }] : /select b.dinner_id, d.venue from bookings/.test(q) ? [{ dinner_id: "2c74a5b2-e629-482f-b310-bf4e24708d6c", venue: "VERIFY-ALBUM-quota" }]
    : /select venue, status from dinners/.test(q) ? [{ venue: "VERIFY-ALBUM-quota", status: "draft" }] : [];
  const TESTVARS = { ...ENV, PHOTO_ALBUM: "true", ALBUM_TEST_SCOPE: "VERIFY-ALBUM-run", ALBUM_TEST_QUOTA_SCOPE: "VERIFY-ALBUM-quota", ALBUM_TEST_QUOTA_CAP: "1000" };
  const albumCalls = async (target) => {
    const calls = [];
    await standInFetch(calls, async () => {
      const headers = { "x-album-token": token, origin: "https://x.test" };
      await target.fetch(new Request("https://x.test/api/photo-album", { headers }), TESTVARS, {});
      await target.fetch(new Request("https://x.test/api/photo-album/photos", { method: "POST", body: Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 1, 2]),
        headers: { ...headers, "x-photo-id": "94a1d30f-13b6-4115-bdfa-c7330c5bf67c" } }), TESTVARS, {});
    }, rowsFor);
    const qs = queries(calls);
    return { pool: qs.filter((q) => /venue = \$\d/.test(q.query)), insert: qs.find((q) => /^insert into guest_photos/.test(q.query.trim())) };
  };
  // The checks' entry refuses a booking whose dinner it hasn't registered, after only the lookup (nothing written).
  const refused = [];
  const r0 = await standInFetch(refused, () => testEntry.fetch(new Request("https://x.test/api/photo-album/photos", { method: "POST", body: Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]),
    headers: { "x-album-token": token, origin: "https://x.test", "x-photo-id": "94a1d30f-13b6-4115-bdfa-c7330c5bf67c" } }), TESTVARS, {}), rowsFor);
  assert.deepEqual([r0.status, (await r0.json()).code], [403, "not_a_fixture"]);
  assert.deepEqual(queries(refused).map((q) => q.query.split(" from ")[0]), ["select b.dinner_id, d.venue"], "only the booking lookup ran");
  const reg = await standInFetch([], () => testEntry.fetch(new Request("https://x.test/api/__album-test/register", { method: "POST",
    body: JSON.stringify({ dinnerId: "2c74a5b2-e629-482f-b310-bf4e24708d6c", pool: "quota" }) }), TESTVARS, {}), rowsFor);
  assert.equal(reg.status, 200, "a draft dinner with the quota label registers");
  const deployed = await albumCalls(app.default), local = await albumCalls(testEntry);
  assert.ok(deployed.pool.length >= 4 && deployed.insert, "the view and the upload ran their pool queries");
  assert.ok(deployed.pool.every((q) => q.params.includes(null) && !q.params.some((p) => /VERIFY/.test(String(p)))), "deployed: every pool query is site-wide");
  assert.deepEqual(deployed.insert.params.slice(7), [null, "104857600"], "deployed: the upload checks the site's 100 MB");
  assert.ok(local.pool.every((q) => q.params.includes("VERIFY-ALBUM-quota")), "the checks' entry: the booking's fixture pool");
  assert.deepEqual(local.insert.params.slice(7), ["VERIFY-ALBUM-quota", "1000"]);
  console.log(`✓ storage pool (stand-in database): the deployed Worker, with every test variable set, ran all ${deployed.pool.length} pool queries site-wide and checked uploads against 100 MB; only the checks' own entry used a fixture pool (scope and cap), and only for a registered fixture dinner (an unregistered booking was refused after one lookup)`);

  for (let i = 0; i < 90; i++) { if (await fetch(`${BASE}/api/config`).then((r) => r.ok).catch(() => false)) break; await new Promise((r) => setTimeout(r, 1000)); }
  // 4. Album off (PHOTO_ALBUM "false", as on production), whatever shape the table has.
  assert.equal((await get("/api/photo-album")).status, 503);
  const list = await get("/api/admin/guest-photos", "host");
  assert.deepEqual([list.status, list.body.enabled, list.body.photos, list.body.dinners], [200, false, [], []]);
  assert.equal((await get("/api/admin/guest-photos", null)).status, 401);
  assert.equal((await get("/api/admin/guest-photos/1b4e28ba-2fa1-11d2-883f-0016d3cca427/image", "host")).status, 404);
  const lib = await get("/api/admin/album", "host");
  assert.ok(lib.status === 200 && lib.body.library.length > 0, "the host's photo library loads");
  assert.equal((await fetch(`${BASE}/album`)).status, 200, "the page itself is static");
  console.log(`✓ with the album off (as on production), with the guest_photos table ${table ? "present" : "absent"}: the guest album answers 503, the host's guest photo list is empty and marked off, and the existing photo library loads`);
  ok = true;
} catch (e) {
  console.error(`✗ ${e.message}`);
  if (e.actual !== undefined || e.expected !== undefined) console.error("  actual:", JSON.stringify(e.actual), " expected:", JSON.stringify(e.expected));
} finally {
  worker.kill(); auth.close();
  try { execSync(`taskkill /pid ${worker.pid} /T /F`, { stdio: "ignore" }); } catch {}
  // wrangler can outlive the shell that started it (and restarts workerd): stop it by its own command line.
  try {
    execSync(`powershell -NoProfile -Command "Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'node.exe' -and $_.CommandLine -like '*wrangler*dev --env preview --port ${PORT} *' } | ForEach-Object { taskkill /pid $_.ProcessId /T /F }"`, { stdio: "ignore" });
  } catch {}
  process.exit(ok ? 0 : 1);
}
