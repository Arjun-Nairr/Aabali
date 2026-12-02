// Ticket 05 checks: menus, the photo album and photo delivery, against the real Worker (wrangler dev).
// These checks replace the whole album, so by default they run only on a DISPOSABLE Neon test branch
// (TEST_DATABASE_URL in .dev.vars; prepare it once with: node scripts/db-setup.mjs --test --seed).
// With --use-dev they run on the dev database instead: the album, photo permissions and album version are snapshotted
// first and restored exactly afterwards (the public homepage shows test data while the checks run).
// Usage: npm run verify:content            (test branch)
//        npm run verify:content -- --use-dev   (dev database, snapshot + restore)
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn, execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { neon } from "@neondatabase/serverless";
import { validateMenu, validateAlbum } from "../src/worker.js";

const vars = Object.fromEntries(readFileSync(new URL("../.dev.vars", import.meta.url), "utf8")
  .split(/\r?\n/).filter((l) => /^\w+=/.test(l)).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).trim()]));
const host = (u) => { try { return new URL(u).hostname.replace("-pooler", ""); } catch { return ""; } };
const useDev = process.argv.includes("--use-dev");
if (!vars.TEST_DATABASE_URL && !useDev) {
  console.error("TEST_DATABASE_URL is not set in .dev.vars. These checks replace the whole album, so they run on a disposable Neon branch (see .dev.vars.example), or on the dev database with --use-dev (snapshot and restore).");
  process.exit(2);
}
if (!useDev && host(vars.TEST_DATABASE_URL) === host(vars.DATABASE_URL)) {
  console.error("TEST_DATABASE_URL points at the same Neon endpoint as DATABASE_URL. Use a separate branch, or --use-dev.");
  process.exit(2);
}
const TARGET = useDev ? vars.DATABASE_URL : vars.TEST_DATABASE_URL;
const sql = neon(TARGET);
const devSql = neon(vars.DATABASE_URL);
const SNAP_TABLES = ["album_photos", "photo_permissions", "album_meta"];
const snapshot = useDev ? Object.fromEntries(await Promise.all(SNAP_TABLES.map(async (t) => [t, await sql.query(`select * from ${t}`)]))) : null;
console.log(useDev ? "Target: dev database (album, permissions and version snapshotted for restore)" : "Target: test branch");
const testDinnerIds = [];

// Validation (no network).
assert.match(validateMenu({ confirmed: false, items: [{ name: "" }] }).error, /Dish 1 needs a name/);
assert.match(validateMenu({ confirmed: true, items: [] }).error, /at least one dish/);
assert.match(validateMenu({ confirmed: false, items: Array(21).fill({ name: "x" }) }).error, /at most 20/);
assert.match(validateAlbum({ version: 0, photos: [{ file: "../etc/passwd" }] }).error, /supplied library/);
assert.match(validateAlbum({ version: 0, photos: [{ file: "dsc05402" }, { file: "dsc05402" }] }).error, /already in the album/);
assert.match(validateAlbum({ photos: [] }).error, /version/);
assert.match(validateAlbum({ version: 0, photos: [], permissions: { dsc05402: true } }).error, /doesn’t need a permission/);
assert.equal(validateAlbum({ version: 0, photos: Array.from({ length: 13 }, () => ({ file: "dsc05402" })) }).error, "The album can hold at most 12 photos");
console.log("✓ validation: menu rules; album version required, library-only files, no duplicates, 12-photo cap, permissions only for photos with people");

// Fake Neon Auth: cookie "fake=host" is the host, "fake=guest" a signed-in non-host.
const auth = createServer((req, res) => {
  const who = /fake=(\w+)/.exec(req.headers.cookie ?? "")?.[1];
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(who ? { user: { id: `verify-${who}`, email: `${who}@example.test` }, session: {} } : null));
}).listen(8790, "127.0.0.1");
const BASE = "http://127.0.0.1:8799";
const worker = spawn("npx", ["wrangler", "dev", "--port", "8799", "--ip", "127.0.0.1", "--var", `"DATABASE_URL:${TARGET}"`, // quoted: the URL contains & and spawn uses a shell
  "--var", "NEON_AUTH_URL:http://127.0.0.1:8790", "--var", "HOST_USER_IDS:verify-host"], { shell: true, stdio: "ignore" });
const call = async (method, path, body, { as = "host", origin = BASE } = {}) => {
  const r = await fetch(BASE + path, { method, body: body && JSON.stringify(body),
    headers: { "content-type": "application/json", origin, ...(as ? { cookie: `fake=${as}` } : {}) } });
  return { status: r.status, body: await r.json().catch(() => null) };
};
const get = (path, as) => fetch(BASE + path, { headers: as ? { cookie: `fake=${as}` } : {} });
const album = async () => (await call("GET", "/api/admin/album")).body;
const save = async (photos, permissions = {}, version) =>
  call("PUT", "/api/admin/album", { version: version ?? (await album()).version, photos, permissions });
const pub = async () => (await get("/api/album")).json();
const variants = (f) => [`/photos/${f}.jpg`, `/photos/${f}-480.webp`, `/photos/${f}-800.webp`, `/photos/${f}-1200.webp`];
const statuses = async (f, as) => Promise.all(variants(f).map(async (u) => (await get(u, as)).status));
const devAlbumBefore = JSON.stringify(await devSql.query("select * from album_photos order by position"));
const devPermsBefore = JSON.stringify(await devSql.query("select file, approved from photo_permissions order by file"));

try {
  for (let i = 0; ; i++) {
    try { if ((await fetch(BASE + "/api/dinners")).ok) break; } catch {}
    if (i > 60) throw new Error("wrangler dev did not start");
    await new Promise((r) => setTimeout(r, 1000));
  }
  // The Worker must be on the target database: a marker written there must be what the API reads back.
  await sql.query("update album_meta set version = 777000 where id");
  assert.equal((await album()).version, 777000, "the test Worker reads the target database");

  // 1. Only the host can change menus or the album.
  const [d1] = await sql.query("insert into dinners (starts_at, venue, capacity, price_fils, status) values ('2031-05-01T19:30:00+04:00', 'VERIFY-05', 10, 26000, 'published') returning id");
  const [d2] = await sql.query("insert into dinners (starts_at, venue, capacity, price_fils, status) values ('2031-05-08T19:30:00+04:00', 'VERIFY-05', 10, 26000, 'published') returning id");
  testDinnerIds.push(d1.id, d2.id);
  const menu = { confirmed: false, items: [{ course: "Main", name: "Machboos", description: "" }] };
  for (const [method, path, body] of [["PUT", `/api/admin/dinners/${d1.id}/menu`, menu], ["PUT", "/api/admin/album", { version: 0, photos: [] }], ["GET", "/api/admin/album"]]) {
    assert.equal((await call(method, path, body, { as: null })).status, 401, `${method} ${path} signed out`);
    assert.equal((await call(method, path, body, { as: "guest" })).status, 403, `${method} ${path} non-host`);
  }
  assert.equal((await call("PUT", `/api/admin/dinners/${d1.id}/menu`, menu, { origin: "https://evil.example" })).status, 403);
  assert.equal((await call("PUT", "/api/admin/album", { version: 777000, photos: [] }, { origin: "https://evil.example" })).status, 403);
  assert.equal((await album()).version, 777000, "refused album saves changed nothing");
  console.log("✓ signed-out (401), non-host (403) and cross-site (403) requests can’t change menus or the album");

  // 2. Menus stay per dinner and the public data follows.
  assert.equal((await call("PUT", `/api/admin/dinners/${d2.id}/menu`, { confirmed: false, items: [{ course: "Sweet", name: "Luqaimat", description: "" }] })).status, 200);
  assert.equal((await call("PUT", `/api/admin/dinners/${d1.id}/menu`, { confirmed: true, items: [{ course: "Main", name: "Machboos", description: "" }, { course: "", name: "Kunafa", description: "" }] })).status, 200);
  const pubDinners = await (await get("/api/dinners")).json();
  const p1 = pubDinners.find((d) => d.id === d1.id), p2 = pubDinners.find((d) => d.id === d2.id);
  assert.deepEqual([p1.menuConfirmed, p1.menu.map((m) => m.name)], [true, ["Machboos", "Kunafa"]]);
  assert.deepEqual([p2.menuConfirmed, p2.menu.map((m) => m.name)], [false, ["Luqaimat"]], "the other dinner’s menu is untouched");
  console.log("✓ menus: saved per dinner with the confirmed flag; another dinner’s menu is untouched; public data follows");

  // 3. Photo delivery follows permission: before approval, after approval, after revocation.
  assert.equal((await save([{ file: "dsc05418", caption: "Guests", alt: "Guests", published: true }, { file: "dsc05402", caption: "Set", alt: "Set", published: true }], { dsc05418: false, dsc05431: false })).status, 200);
  assert.deepEqual(await statuses("dsc05418"), [404, 404, 404, 404], "anonymous: every variant hidden before approval");
  assert.deepEqual(await statuses("dsc05418", "guest"), [404, 404, 404, 404], "a signed-in non-host can’t preview");
  const preview = await get("/photos/dsc05418-480.webp", "host");
  assert.equal(preview.status, 200); assert.equal(preview.headers.get("cache-control"), "private, no-store"); assert.match(preview.headers.get("content-type"), /image\/webp/);
  assert.deepEqual(await statuses("dsc05418", "host"), [200, 200, 200, 200], "host preview of every variant");
  let p = await pub();
  assert.deepEqual(p.photos.map((x) => x.file), ["dsc05402"]);
  assert.deepEqual(Object.keys(p.fixed), ["nextTable"], "one fixed slot (Ticket 12: the second host photo was removed)");
  assert.equal(p.fixed.nextTable.file, "dsc05401", "the fixed slot uses its substitute before approval");
  assert.deepEqual(await statuses("dsc05431"), [404, 404, 404, 404]);
  assert.equal((await get("/assets/dsc05418-480.webp")).status, 404, "no unprotected copy in /assets");
  assert.equal((await get("/assets/dsc05401-480.webp")).status, 200, "substitutes are ordinary assets");

  assert.equal((await save((await album()).album, { dsc05418: true, dsc05431: true })).status, 200);
  assert.deepEqual(await statuses("dsc05418"), [200, 200, 200, 200], "anonymous: every variant served after approval");
  const approvedRes = await get("/photos/dsc05418-800.webp");
  assert.equal(approvedRes.headers.get("cache-control"), "public, max-age=0, must-revalidate", "revalidated on every use, so revocation takes effect at once");
  p = await pub();
  assert.deepEqual(p.photos.map((x) => [x.file, x.path]), [["dsc05418", "/photos/dsc05418"], ["dsc05402", "/assets/dsc05402"]]);
  assert.equal(p.fixed.nextTable.file, "dsc05431", "approved fixed photo replaces its substitute");
  assert.deepEqual(await statuses("dsc05431"), [200, 200, 200, 200]);

  assert.equal((await save((await album()).album, { dsc05418: false, dsc05431: false })).status, 200);
  assert.deepEqual(await statuses("dsc05418"), [404, 404, 404, 404], "anonymous: every variant hidden again after revocation");
  assert.deepEqual(await statuses("dsc05431"), [404, 404, 404, 404]);
  p = await pub();
  assert.deepEqual([p.photos.map((x) => x.file), p.fixed.nextTable.file], [["dsc05402"], "dsc05401"]);
  assert.ok(!JSON.stringify(p).includes("approved"), "public album exposes no approval data");
  console.log("✓ photo files: hidden (404, no-store) before approval and after revocation for every variant; served after approval; host can always preview; fixed slots switch to substitutes");

  // 4. One public collection (needs db/public-album.sql): the Photo Album gets every eligible photo in album order;
  // Past dinners gets the 4 most recently published, skipping photos the homepage already shows (hero, host portrait,
  // menu, the fixed slot's photo). Unpublishing or revoking permission removes a photo from both.
  const twelve = ["dsc05402", "dsc05418", "dsc05394", "dsc05437", "dsc05420", "dsc05413", "dsc05410", "dsc05389", "dsc05401", "dsc05390", "dsc05384", "dsc05432"]
    .map((file, i) => ({ file, caption: `c${i + 1}`, alt: file, published: !["dsc05413", "dsc05390"].includes(file) })); // 05413, 05390 unpublished
  assert.equal((await save(twelve, { dsc05418: false, dsc05420: true, dsc05384: true, dsc05432: false })).status, 200);
  p = await pub();
  const shown = ["dsc05402", "dsc05394", "dsc05437", "dsc05420", "dsc05410", "dsc05389", "dsc05401", "dsc05384"];
  assert.deepEqual(p.photos.map((x) => x.file), shown, "every eligible photo in album order (skips unpublished 05413/05390 and unapproved 05418/05432)");
  const fresh = ["dsc05394", "dsc05437", "dsc05420", "dsc05410"];
  assert.deepEqual(p.latest, fresh, "photos published in one save share its date (album order); 05402, published in an earlier save, is older");
  await new Promise((r) => setTimeout(r, 1100));
  assert.equal((await save(twelve.map((x) => ({ ...x, published: true })), { dsc05420: true, dsc05384: true })).status, 200); // publishes 05413, 05390
  p = await pub();
  assert.deepEqual(p.latest, ["dsc05390", ...fresh.slice(0, 3)], "a newly published photo leads Past dinners; the others keep their dates");
  assert.ok(p.photos.some((x) => x.file === "dsc05413") && !p.latest.includes("dsc05413"), "the menu photo, newly published, is in the album but not repeated in Past dinners");
  assert.ok(!p.latest.includes("dsc05389") && !p.latest.includes("dsc05401"), "nor the host portrait or the fixed slot's photo");
  assert.equal((await save(twelve.map((x) => ({ ...x, published: x.file !== "dsc05402" })), { dsc05420: false, dsc05384: true })).status, 200);
  p = await pub();
  for (const gone of ["dsc05402", "dsc05420"]) assert.ok(!p.photos.some((x) => x.file === gone) && !p.latest.includes(gone), `${gone} left both pages`);
  assert.ok(!JSON.stringify(p).includes("published"), "public album exposes no publish dates");
  console.log("✓ public collection: the Photo Album shows every eligible photo in order; Past dinners the 4 newest; unpublishing or revoking permission removes a photo from both");

  // 5. Overlapping and stale saves: exactly one of two saves from the same version wins; the loser changes nothing.
  const v0 = (await album()).version;
  const a = [{ file: "dsc05437", caption: "A", alt: "A", published: true }];
  const b = [{ file: "dsc05410", caption: "B", alt: "B", published: true }, { file: "dsc05402", caption: "B2", alt: "B2", published: true }];
  for (let round = 0; round < 5; round++) {
    const v = (await album()).version;
    const [ra, rb] = await Promise.all([save(a, {}, v), save(b, {}, v)]);
    assert.deepEqual([ra.status, rb.status].sort(), [200, 409], `round ${round}: one save wins, one is refused`);
    const winner = ra.status === 200 ? a : b, loser = ra.status === 200 ? rb : ra;
    const now = await album();
    assert.equal(now.version, v + 1);
    assert.deepEqual(now.album.map((x) => x.file), winner.map((x) => x.file), "stored album is the winner’s, intact");
    assert.deepEqual(loser.body.album.map((x) => x.file), winner.map((x) => x.file), "the refusal returns the current saved state");
    assert.match(loser.body.error, /changed somewhere else/);
  }
  const stale = await save(a, {}, v0);
  assert.equal(stale.status, 409, "a save from an old copy is refused");
  console.log("✓ overlapping saves: in 5 rounds of two simultaneous saves from the same version, one wins, one is refused with the current state; stale saves refused");

  console.log("\nAll Ticket 05 checks passed.");
} finally {
  try {
    if (testDinnerIds.length) await sql.query("delete from dinners where id = any($1::uuid[])", [testDinnerIds]);
    if (snapshot) {
      await sql.transaction((tx) => [
        ...SNAP_TABLES.map((t) => tx.query(`delete from ${t}`)),
        ...SNAP_TABLES.map((t) => tx.query(`insert into ${t} select * from jsonb_populate_recordset(null::${t}, $1::jsonb)`, [JSON.stringify(snapshot[t])])),
      ]);
    }
    assert.equal(JSON.stringify(await devSql.query("select * from album_photos order by position")), devAlbumBefore, "dev album as before");
    assert.equal(JSON.stringify(await devSql.query("select file, approved from photo_permissions order by file")), devPermsBefore, "dev permissions as before");
    console.log(`Cleanup: removed ${testDinnerIds.length} test dinner(s)${snapshot ? "; restored the dev album, permissions and album version from the snapshot" : " from the test branch; the dev database was not touched"}.`);
  } finally {
    auth.close();
    try { execSync(`taskkill /pid ${worker.pid} /T /F`, { stdio: "ignore" }); } catch { worker.kill(); }
  }
}
