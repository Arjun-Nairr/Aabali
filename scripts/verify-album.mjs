// Private dinner photo album checks (images and records in Neon): links and eligibility, types and the 512 KB limit,
// upload and retry, one photo per booking and the storage cap under simultaneous uploads (a smaller photo fits the room
// a larger one doesn't), private viewing and host approval (approve, reject, remove, swap), public-use permissions,
// deadlines, 30-day expiry (the image goes; the booking's one upload stays used until uploads close), cleanup, and
// fixture teardown in one transaction per run.
// Runs the checks' own local Worker entry (scripts/album-test-worker.js, never deployed) on the dev database, with
// copies of the supplied A'abali photos. It lets through only bookings of fixture dinners this run has registered (each
// is registered as it is created), and gives them a storage pool limited to those fixtures, so uploads, expiry cleanup
// and the quota never touch or count anyone else's photos; the quota checks use a second fixture label with a small cap
// instead of filling the site's 100 MB.
// Each run has its own id: its draft dinners are labelled "VERIFY-ALBUM-<run>" (quota: "VERIFY-ALBUM-<run>-quota") and
// its fictional bookings carry token_hash "verify-album-<run>". Teardown removes exactly the rows each run created (by
// dinner id). Everything else (other dinners, bookings, payments, the homepage album, photo permissions and other guest
// photos) is checksummed before and after.
// Needs the Neon album table (db/album.sql). Usage: npm run verify:album
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createHmac, randomUUID } from "node:crypto";
import { spawn, execSync } from "node:child_process";
import { readFileSync, mkdtempSync, rmSync, openSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { neon } from "@neondatabase/serverless";
import { removeRuns, recoveryNote } from "./album-cleanup.mjs";
import { cleanupGuestPhotos, storageRoom, ALBUM_SITE } from "../src/worker.js";

const vars = Object.fromEntries(readFileSync(new URL("../.dev.vars", import.meta.url), "utf8")
  .split(/\r?\n/).filter((l) => /^\w+=/.test(l)).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).trim()]));
const sql = neon(vars.DATABASE_URL);
const [shape] = await sql.query(`select to_regclass('public.guest_photo_attempts') is null as no_attempts,
  exists (select 1 from information_schema.columns where table_name = 'guest_photos' and column_name = 'data') as has_data,
  to_regclass('public.guest_photos_booking_key') is not null as one_per_booking`);
if (!shape.no_attempts || !shape.has_data || !shape.one_per_booking) {
  console.error("The Neon album table isn't set up yet (db/album.sql: guest_photos with its data column and one-per-booking index, and no guest_photo_attempts). After the owner approves the migration, apply it with: npm run db:setup -- --album");
  process.exit(1);
}

const SECRET = "verify-album-link-secret-not-used-anywhere-else";
const PORT = 8766, BASE = `http://127.0.0.1:${PORT}`;
const RUN = randomUUID().slice(0, 8);
const CAP = 100 * 1024 * 1024, MAX = 512 * 1024;
// One fixture run: its labels, and every dinner it creates (teardown works from these ids, never from a label).
const run = (id) => ({ id, venue: `VERIFY-ALBUM-${id}`, mark: `verify-album-${id}`, dinners: [] });
const me = run(RUN), VENUE = me.venue, quota = run(`${RUN}-quota`);
const P2_SIZE = readFileSync(new URL("../public/assets/dsc05399.jpg", import.meta.url)).length;
const QUOTA_CAP = P2_SIZE + 300000; // after one P2 upload, 300,000 bytes of room: P1 (210 KB) fits, P3 (402 KB) doesn't
const listener = (port) => {
  try { return execSync("netstat -ano", { encoding: "utf8" }).split(/\r?\n/).find((l) => l.includes(`127.0.0.1:${port} `) && l.includes("LISTENING"))?.trim().split(/\s+/).pop() ?? null; }
  catch { return null; }
};
for (const port of [PORT, 8765]) if (listener(port)) { console.error(`Port ${port} is already in use (process ${listener(port)}), perhaps by an interrupted run. Stop it and try again.`); process.exit(1); }
const persist = mkdtempSync(join(tmpdir(), "aabali-album-"));
const auth = createServer((req, res) => {
  const who = /fake=(\w+)/.exec(req.headers.cookie ?? "")?.[1];
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(who ? { user: { id: `verify-${who}`, email: `${who}@example.test` }, session: {} } : null));
}).listen(8765, "127.0.0.1");
const worker = spawn("npx", ["wrangler", "dev", "scripts/album-test-worker.js", "--port", String(PORT), "--ip", "127.0.0.1", "--persist-to", persist,
  "--var", `MANAGE_LINK_SECRET:${SECRET}`, "--var", `SITE_URL:${BASE}`, "--var", "PHOTO_ALBUM:true", "--var", `ALBUM_TEST_SCOPE:${VENUE}`,
  "--var", `ALBUM_TEST_QUOTA_SCOPE:${quota.venue}`, "--var", `ALBUM_TEST_QUOTA_CAP:${QUOTA_CAP}`,
  "--var", "NEON_AUTH_URL:http://127.0.0.1:8765", "--var", "HOST_USER_IDS:verify-host"],
  { shell: true, stdio: process.env.ALBUM_DEBUG ? ["ignore", openSync(process.env.ALBUM_DEBUG, "w"), openSync(process.env.ALBUM_DEBUG + ".err", "w")] : "ignore" });

const sign = (id, purpose) => `${id}.${createHmac("sha256", SECRET).update(`${purpose}:${id}`).digest("base64url")}`;
// Copies of the supplied photos (read into memory; the files themselves are untouched).
const photo = (f) => readFileSync(new URL(`../public/assets/${f}`, import.meta.url));
const live = async (id) => (await sql.query("select data is not null as has_image, bytes from guest_photos where id = $1", [id]))[0] ?? null;
const P1 = photo("dsc05400.jpg"), P2 = photo("dsc05399.jpg"), P3 = photo("dsc05389.jpg"), WEBP = photo("dsc05401-480.webp");
const BIG = photo("dsc05401.jpg"); // 701 KB as supplied: over the 512 KB limit
assert.ok(P1.length < MAX && P2.length < MAX && P3.length < MAX && BIG.length > MAX);
const HEIC = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypheic"), Buffer.alloc(64)]);
const api = async (path, { token, method = "GET", body, headers = {}, origin = BASE, raw = false } = {}) => {
  const r = await fetch(BASE + path, { method, body, headers: { origin, ...(token ? { "x-album-token": token } : {}), ...headers } });
  return { status: r.status, body: raw ? Buffer.from(await r.arrayBuffer()) : await r.json().catch(() => null), type: r.headers.get("content-type"), cache: r.headers.get("cache-control") };
};
const upload = (token, { bytes = P1, id = randomUUID(), publicOk = false } = {}) =>
  api("/api/photo-album/photos", { token, method: "POST", body: bytes, headers: { "x-photo-id": id, "x-public-ok": String(publicOk), "content-type": "image/jpeg" } })
    .then((r) => ({ ...r, id }));
const host = async (path, { method = "GET", body, who = "host" } = {}) => {
  const r = await fetch(BASE + path, { method, body: body && JSON.stringify(body),
    headers: { "content-type": "application/json", origin: BASE, ...(who ? { cookie: `fake=${who}` } : {}) } });
  return { status: r.status, body: await r.json().catch(() => null) };
};
const review = (id, body) => host(`/api/admin/guest-photos/${id}`, { method: "POST", body });
const view = async (token) => (await api("/api/photo-album", { token })).body;
const count = async (where, args) => (await sql.query(`select count(*)::int as n from guest_photos where ${where}`, args))[0].n;
const hostImage = async (id) => {
  const r = await fetch(`${BASE}/api/admin/guest-photos/${id}/image`, { headers: { cookie: "fake=host" } });
  return { status: r.status, type: r.headers.get("content-type"), cache: r.headers.get("cache-control"), body: Buffer.from(await r.arrayBuffer()) };
};
// Ages a photo: uploaded this long ago.
const age = (id, interval) => sql.query("update guest_photos set uploaded_at = now() - $2::interval where id = $1", [id, interval]);

// A dinner on a Dubai calendar day `days` before today (19:30 Dubai).
async function dinner(daysAgo, r = me) {
  const [d] = await sql.query(
    `insert into dinners (starts_at, venue, capacity, price_fils, status)
     values ((date_trunc('day', now() at time zone 'Asia/Dubai') - make_interval(days => $1) + interval '19 hours 30 minutes') at time zone 'Asia/Dubai',
             $2, 300, 26000, 'draft') returning id`, [daysAgo, r.venue]);
  r.dinners.push(d.id);
  // This run's own fixtures (ordinary and quota) are registered with the test Worker; other runs' dinners never are.
  const pool = r === me ? "run" : r === quota ? "quota" : null;
  if (pool) {
    const res = await fetch(`${BASE}/api/__album-test/register`, { method: "POST", body: JSON.stringify({ dinnerId: d.id, pool }) });
    if (!res.ok) throw new Error(`couldn't register fixture dinner ${d.id}: ${res.status} ${await res.text()}`);
  }
  return d.id;
}
async function booking(dinnerId, name, seats, { status = "confirmed", paid = true, noShow = false } = {}, r = me) {
  const [b] = await sql.query(
    `insert into bookings (dinner_id, seats, unit_price_fils, status, hold_expires_at, token_hash, booker_name, booker_email,
                           confirmed_at, cancelled_at, cancelled_by, no_show_at)
     values ($1, $2, 26000, $3, now(), $4, $5, $6, case when $3 <> 'held' then now() - interval '9 days' end,
             case when $3 = 'cancelled' then now() - interval '8 days' end, case when $3 = 'cancelled' then 'buyer' end,
             case when $7 then now() end) returning id`,
    [dinnerId, seats, status, r.mark, `${name} Verify`, `${name.toLowerCase()}-${r.id}@example.test`, noShow]);
  const [p] = await sql.query(
    "insert into payments (booking_id, ziina_id, amount_fils, test, status, resolution) values ($1, $2, $3, true, 'completed', 'confirmed') returning id",
    [b.id, paid ? `${r.mark}-${b.id}` : null, seats * 26000]);
  await sql.query("update bookings set confirmed_payment_id = $2 where id = $1", [b.id, p.id]);
  return { id: b.id, token: sign(b.id, "album") };
}
// n fictional bookings at once (no payment: they are only owners for photos inserted directly).
const bulkBookings = async (dinnerId, n, r = me) => (await sql.query(
  `insert into bookings (dinner_id, seats, unit_price_fils, status, hold_expires_at, token_hash, booker_name, booker_email, confirmed_at)
   select $1, 1, 26000, 'confirmed', now(), $2, 'Bulk ' || i || ' Verify', 'bulk-' || i || '-' || $3 || '@example.test', now()
   from generate_series(1, $4) as i returning id`, [dinnerId, r.mark, r.id, n])).map((x) => x.id);
// Everything this check must leave alone: other dinners, bookings and payments (outside this run's labels), the
// homepage album and photo permissions, and guest photos of other dinners.
const otherData = async () => (await sql.query(
  `select (select md5(coalesce(string_agg(id::text || status || coalesce(venue, ''), ',' order by id), '')) from dinners where coalesce(venue, '') not like 'VERIFY-ALBUM-${RUN}%') dinners,
          (select md5(coalesce(string_agg(b.id::text || b.status, ',' order by b.id), '')) from bookings b join dinners d on d.id = b.dinner_id where coalesce(d.venue, '') not like 'VERIFY-ALBUM-${RUN}%') bookings,
          (select md5(coalesce(string_agg(p.id::text || p.status, ',' order by p.id), '')) from payments p join bookings b on b.id = p.booking_id join dinners d on d.id = b.dinner_id where coalesce(d.venue, '') not like 'VERIFY-ALBUM-${RUN}%') payments,
          (select md5(coalesce(string_agg(a::text, ',' order by a::text), '')) from album_photos a) album_photos,
          (select md5(coalesce(string_agg(x::text, ',' order by x::text), '')) from photo_permissions x) photo_permissions,
          (select count(*)::int from guest_photos g join dinners d on d.id = g.dinner_id where coalesce(d.venue, '') not like 'VERIFY-ALBUM-${RUN}%') other_guest_photos`))[0];
const teardown = async (r) => { const [f] = await removeRuns(sql, [r]); if (f) throw new Error(f.error); };
let neighbour = null;
const moreRuns = []; // further runs made by the checks, removed at the end like this one

const before = await otherData();
let ok = false;
try {
  for (let i = 0; i < 90; i++) { if (await fetch(`${BASE}/api/config`).then((r) => r.ok).catch(() => false)) break; await new Promise((r) => setTimeout(r, 1000)); }

  const A = await dinner(1), B = await dinner(1), C = await dinner(1), OPEN30 = await dinner(30), CLOSED31 = await dinner(31);
  const VIEW60 = await dinner(60), GONE61 = await dinner(61), FUTURE = await dinner(-3), E = await dinner(1);
  const solo = await booking(A, "Sara", 1), party = await booking(A, "Party", 3), other = await booking(B, "Bilal", 2);
  const cancelled = await booking(A, "Cancel", 2, { status: "cancelled" }), noShow = await booking(A, "Absent", 2, { noShow: true });
  const unpaid = await booking(A, "Unpaid", 2, { paid: false }), future = await booking(FUTURE, "Early", 2);

  // 1. Links: own purpose, eligible bookings only.
  for (const [name, t] of [["no token", ""], ["garbage", "x.y"], ["manage link", sign(solo.id, "manage")], ["survey link", sign(solo.id, "feedback")],
    ["cancelled", cancelled.token], ["no-show", noShow.token], ["unpaid", unpaid.token], ["future dinner", future.token]])
    assert.equal((await api("/api/photo-album", { token: t })).status, 404, name);
  assert.equal((await fetch(`${BASE}/api/manage`, { headers: { "x-manage-token": solo.token } })).status, 404, "album link doesn't open Manage Booking");
  assert.equal((await fetch(`${BASE}/api/feedback`, { headers: { "x-feedback-token": solo.token } })).status, 404, "album link doesn't open the survey");
  const v0 = await view(solo.token);
  assert.deepEqual([v0.uploadsOpen, v0.viewingOpen, v0.allowance, v0.maxBytes, v0.album, v0.mine], [true, true, { used: 0, max: 1 }, MAX, [], []]);
  assert.equal((await api("/api/photo-album/photos", { token: solo.token, method: "POST", body: P1, origin: "https://evil.example",
    headers: { "x-photo-id": randomUUID() } })).status, 403, "cross-site upload refused");
  console.log("✓ links: the album link opens only its own album; Manage Booking, survey, invalid, cancelled, no-show, unpaid and future-dinner links are refused; album links don't open Manage Booking or the survey; cross-site uploads refused");

  // 2. Types and the 512 KB limit; refusals use nothing.
  assert.equal((await upload(solo.token, { bytes: HEIC })).status, 415);
  assert.equal((await upload(solo.token, { bytes: Buffer.from("not an image at all") })).status, 415);
  const big = await upload(solo.token, { bytes: BIG });
  assert.deepEqual([big.status, /512 KB/.test(big.body.error)], [413, true], "a supplied photo over 512 KB, sent uncompressed, is refused");
  assert.equal((await view(solo.token)).allowance.used, 0);
  assert.equal(await count("booking_id = $1", [solo.id]), 0);
  console.log(`✓ type and size: HEIC and non-images refused (415); a ${Math.round(BIG.length / 1024)} KB photo refused (413, limit 512 KB); refusals store nothing`);

  // 3. Upload and retry: the image is stored in Neon byte for byte; a resend with the same id (a lost answer) returns the
  // saved photo and doesn't replace it; a second photo for the booking is refused.
  const first = await upload(solo.token, { bytes: P1 });
  assert.deepEqual([first.status, first.body.status, first.body.allowance], [201, "pending", { used: 1, max: 1 }]);
  const [stored] = await sql.query("select bytes, content_type, octet_length(data) as len, data = decode($2, 'base64') as same from guest_photos where id = $1", [first.id, P1.toString("base64")]);
  assert.deepEqual([stored.bytes, stored.len, stored.content_type, stored.same], [P1.length, P1.length, "image/jpeg", true], "the image is in Neon, unchanged");
  const resend = await upload(solo.token, { id: first.id, bytes: P2 });
  assert.deepEqual([resend.status, resend.body.status, resend.body.allowance.used], [200, "pending", 1]);
  assert.ok((await hostImage(first.id)).body.equals(P1), "the resend didn't replace the saved image");
  const second = await upload(solo.token, { bytes: P2 });
  assert.deepEqual([second.status, second.body.code], [409, "one_per_booking"]);
  assert.equal(await count("booking_id = $1", [solo.id]), 1);
  console.log("✓ upload and retry: the photo is stored in Neon byte for byte; a resend with the same id returns the saved photo without replacing or counting it twice; a second photo for the booking is refused");

  // 4. Simultaneous uploads at the limits.
  // a. One booking (a forwarded link on several phones): 8 different photos at once, exactly one saved.
  const race = await Promise.all(Array.from({ length: 8 }, (_, i) => upload(party.token, { bytes: i % 2 ? P2 : P3 })));
  assert.deepEqual([race.filter((r) => r.status === 201).length, race.filter((r) => r.status === 409 && r.body.code === "one_per_booking").length], [1, 7]);
  assert.equal(await count("booking_id = $1", [party.id]), 1);
  // b. The same photo sent 5 times at once (retries racing): one save, four answers from it.
  const same = await booking(A, "Same", 1), sameId = randomUUID();
  const dup = await Promise.all(Array.from({ length: 5 }, () => upload(same.token, { id: sameId, bytes: P2 })));
  assert.deepEqual(dup.map((r) => r.status).sort(), [200, 200, 200, 200, 201]);
  assert.equal(await count("booking_id = $1", [same.id]), 1);
  // c. The storage cap, in the quota fixtures' own pool (cap QUOTA_CAP), never the site's. One P2 leaves 300,000 bytes:
  // a larger photo (P3, 402 KB) is refused, then a smaller one (P1, 210 KB) fits the same room. Then 89,651 bytes are
  // left: six simultaneous WebP uploads (40 KB each) save exactly two.
  const Q = await dinner(1, quota);
  const qb = await Promise.all(Array.from({ length: 9 }, (_, i) => booking(Q, `Quota${i}`, 1, {}, quota)));
  assert.equal((await upload(qb[0].token, { bytes: P2 })).status, 201);
  const roomNow = (await view(qb[1].token)).storageRoom;
  assert.equal(roomNow, QUOTA_CAP - P2.length, "the page is told the actual room left");
  const larger = await upload(qb[1].token, { bytes: P3 });
  assert.deepEqual([larger.status, larger.body.code, larger.body.storageRoom], [409, "storage_full", roomNow], "larger than the room: refused");
  assert.match(larger.body.error, /up to 292 KB/, "and told the size that fits");
  const smaller = await upload(qb[1].token, { bytes: P1 });
  assert.equal(smaller.status, 201, "smaller than the same room: saved");
  const left = QUOTA_CAP - P2.length - P1.length;
  const capRace = await Promise.all(qb.slice(2, 8).map((b) => upload(b.token, { bytes: WEBP })));
  assert.deepEqual([capRace.filter((r) => r.status === 201).length, capRace.filter((r) => r.status === 409 && r.body.code === "storage_full").length],
    [Math.floor(left / WEBP.length), 6 - Math.floor(left / WEBP.length)]);
  const qPool = { scope: quota.venue, cap: QUOTA_CAP };
  const qRoom = await storageRoom(sql, qPool);
  assert.ok(qRoom < WEBP.length && qRoom === left - 2 * WEBP.length, `the quota pool is full (${qRoom} bytes left)`);
  // The full quota pool blocks no ordinary upload: this run's own pool still takes one, and the site's room (what the
  // deployed Worker checks) is far above 512 KB.
  const ordinary = await booking(A, "Ordinary", 1);
  assert.equal((await upload(ordinary.token, { bytes: P1 })).status, 201, "an upload outside the quota fixtures isn't blocked");
  assert.ok(await storageRoom(sql, ALBUM_SITE) >= MAX, "the site has room: fixtures can't fill the real quota");
  console.log(`✓ simultaneous uploads: 8 different photos through one link save exactly 1; the same photo sent 5 times at once saves once (one 201, four 200); in the quota fixtures' own pool, a ${Math.round(P3.length / 1024)} KB photo was refused and a ${Math.round(P1.length / 1024)} KB one saved against the same ${Math.round(roomNow / 1024)} KB of room, then 6 simultaneous ${Math.round(WEBP.length / 1024)} KB uploads saved exactly 2; meanwhile an ordinary upload succeeded and the site's room stayed above 512 KB`);

  // 5. Approval is the visibility gate: guests read approved photos of their own dinner only; pending ones only the host.
  const pend = race.find((r) => r.status === 201).id;
  assert.equal((await api(`/api/photo-album/photos/${pend}`, { token: party.token })).status, 404, "not even the uploader's link opens a pending photo");
  assert.equal((await api(`/api/photo-album/photos/${pend}`, { token: solo.token })).status, 404);
  assert.equal((await api(`/api/photo-album/photos/${pend}`)).status, 404, "no link, no photo");
  assert.equal((await host(`/api/admin/guest-photos/${pend}/image`, { who: null })).status, 401, "no host session, no photo");
  const hi = await hostImage(pend);
  assert.deepEqual([hi.status, hi.cache], [200, "private, no-store"]);
  assert.deepEqual((await view(party.token)).mine.find((p) => p.id === pend)?.status, "pending", "the uploader sees it awaiting review");
  assert.ok(!(await view(solo.token)).album.length, "pending photos stay out of the gallery");
  assert.equal((await review(pend, { action: "approve" })).status, 200);
  const seen = await api(`/api/photo-album/photos/${pend}`, { token: solo.token, raw: true });
  assert.ok(seen.status === 200 && seen.body.equals(hi.body) && seen.type === hi.type, "approved: every link for the dinner sees the stored image");
  assert.equal(seen.cache, "private, no-store");
  assert.equal((await api(`/api/photo-album/photos/${pend}`, { token: other.token })).status, 404, "another dinner's link can't read it");
  assert.deepEqual((await view(solo.token)).album.map((p) => p.id), [pend]);
  assert.equal((await review(first.id, { action: "reject" })).body.status, "rejected");
  assert.equal((await view(solo.token)).mine[0].status, "rejected", "the uploader sees it wasn't added");
  console.log("✓ private viewing and approval: pending photos open only for the host (not the uploader's link, another booking's, or without a link or session); once approved, every link for that dinner reads the stored image (private, no-store) and other dinners' links can't; a rejection shows to its uploader");

  // 6. Approved album: 30 shown; the 31st needs a swap; the swap is all or nothing; concurrent approvals respect the cap.
  const cOwners = await bulkBookings(C, 36);
  const pendingC = (await sql.query(
    `insert into guest_photos (id, dinner_id, booking_id, content_type, bytes, data)
     select gen_random_uuid(), $1, o, 'image/webp', $3, decode($2, 'base64') from unnest($4::uuid[]) as o returning id`,
    [C, WEBP.toString("base64"), WEBP.length, cOwners])).map((r) => r.id);
  const approvals = await Promise.all(pendingC.slice(0, 34).map((id) => review(id, { action: "approve" })));
  assert.equal(approvals.filter((r) => r.status === 200).length, 30, "approvals stop at 30");
  assert.equal(await count("dinner_id = $1 and status = 'approved'", [C]), 30);
  const swapIn = pendingC[35], swapOut = (await sql.query("select id from guest_photos where dinner_id = $1 and status = 'approved' limit 1", [C]))[0].id;
  const full = await review(swapIn, { action: "approve" });
  assert.deepEqual([full.status, /swap out/.test(full.body.error)], [409, true]);
  assert.equal((await review(swapIn, { action: "approve", replace: pendingC[34] })).status, 409, "naming a photo that isn't in the album");
  assert.equal(await count("id = any($1::uuid[]) and status = 'pending'", [[swapIn, pendingC[34]]]), 2, "a failed swap changes nothing");
  const swapped = await review(swapIn, { action: "approve", replace: swapOut });
  assert.deepEqual([swapped.status, swapped.body.swappedOut], [200, swapOut]);
  assert.equal(await count("dinner_id = $1 and status = 'approved'", [C]), 30);
  assert.equal((await sql.query("select status from guest_photos where id = $1", [swapOut]))[0].status, "removed");
  assert.equal((await review(swapIn, { action: "remove" })).body.status, "removed");
  assert.equal((await review(swapIn, { action: "reject" })).status, 409, "reject applies to pending photos only");
  assert.equal((await review(swapIn, { action: "approve" })).status, 200, "a removed photo can be added back");
  console.log("✓ full album: 34 simultaneous approvals stop at 30; the 31st needs a swap; a swap naming a photo that isn't in the album changes nothing; a valid swap takes one out and puts one in together; remove and add back work");

  // 7. Public use is separate from the album: needs the uploader's choice and the host's people confirmation.
  const other2 = await booking(B, "Bilal2", 1);
  const pub = await upload(other.token, { bytes: P3, publicOk: true }), priv = await upload(other2.token, { bytes: P2 });
  assert.deepEqual([pub.status, priv.status], [201, 201]);
  assert.equal((await review(priv.id, { action: "permissions", publicSelected: true })).status, 409, "uploader didn't allow public use");
  assert.equal((await review(pub.id, { action: "permissions", publicSelected: true })).status, 409, "people not confirmed yet");
  assert.equal((await review(pub.id, { action: "permissions", peopleCleared: true })).status, 200);
  assert.equal((await review(pub.id, { action: "permissions", publicSelected: true })).body.publicSelected, true);
  assert.equal((await sql.query("select status from guest_photos where id = $1", [pub.id]))[0].status, "pending", "selecting for public use doesn't approve it");
  const withdrawn = await review(pub.id, { action: "permissions", publicOk: false });
  assert.deepEqual([withdrawn.body.publicOk, withdrawn.body.publicSelected], [false, false]);
  assert.equal((await review(pub.id, { action: "permissions", publicOk: true })).status, 400, "the host can't grant public use for the guest");
  console.log("✓ public use: off unless the uploader ticked it; selectable only once the host confirms people in it agreed; independent of album approval; a recorded withdrawal clears the selection");

  // 8. Host list: one library, filtered by dinner, with the site's storage use.
  const all = await host("/api/admin/guest-photos"), onlyB = await host(`/api/admin/guest-photos?dinner=${B}`);
  assert.ok(all.body.photos.some((p) => p.dinnerId === A) && all.body.photos.some((p) => p.dinnerId === B));
  assert.ok(onlyB.body.photos.length === 2 && onlyB.body.photos.every((p) => p.dinnerId === B && p.expiresAt));
  assert.ok(all.body.storageUsed > 0 && all.body.limits.storageCap === CAP && !("data" in all.body.photos[0]), "no image data in the list");
  assert.equal((await host("/api/admin/guest-photos", { who: "other" })).status, 403);
  console.log("✓ host library: all dinners or one dinner, with expiry dates and site storage use (no image data in the list); refused to signed-in non-hosts");

  // 9. Deadlines from the Dubai dinner date: uploads through the 30th day after dinner; the album closes 30 days later.
  const b30 = await booking(OPEN30, "Day30", 1), b31 = await booking(CLOSED31, "Day31", 1);
  const b60 = await booking(VIEW60, "Day60", 1), b61 = await booking(GONE61, "Day61", 1);
  assert.equal((await upload(b30.token, { bytes: P2 })).status, 201, "30 days after: still open");
  const v31 = await view(b31.token);
  assert.deepEqual([v31.uploadsOpen, v31.viewingOpen], [false, true]);
  assert.equal((await upload(b31.token)).status, 403, "31 days after: uploads closed, album still viewable");
  assert.equal((await view(b60.token)).viewingOpen, true, "60 days after: still viewable");
  assert.equal((await api("/api/photo-album", { token: b61.token })).status, 410, "61 days after: closed");
  const [{ close }] = await sql.query(`select ((date_trunc('day', d.starts_at at time zone 'Asia/Dubai') + interval '31 days') at time zone 'Asia/Dubai') as close from dinners d where id = $1`, [CLOSED31]);
  assert.equal(v31.uploadsClose, new Date(close).toISOString());
  assert.equal(new Date(v31.uploadsClose).getUTCHours(), 20, "uploads close at midnight Dubai (20:00 UTC)");
  assert.equal(Date.parse(v31.viewingClose) - Date.parse(v31.uploadsClose), 30 * 86400000, "the album closes 30 days after uploads do");
  console.log("✓ deadlines: uploads open on the 30th day after dinner and closed from the 31st (read-only album); the album stays viewable to day 60 and is closed (410) from day 61, each at midnight Dubai time");

  // 10. Expiry, 30 days after upload, while the dinner's upload window is still open (dinner E, yesterday).
  const e1 = await booking(E, "Expire", 1), e2 = await booking(E, "Neighbour2", 1);
  const ePhoto = await upload(e1.token, { bytes: P1 });
  assert.equal(ePhoto.status, 201);
  assert.equal((await review(ePhoto.id, { action: "approve" })).status, 200);
  await age(ePhoto.id, "29 days 23 hours 59 minutes");
  assert.deepEqual((await view(e2.token)).album.map((p) => p.id), [ePhoto.id], "a minute before: still shown");
  await age(ePhoto.id, "30 days 1 second");
  assert.ok((await sql.query("select data is not null as d from guest_photos where id = $1", [ePhoto.id]))[0].d, "the image is still stored");
  // Hidden at once, before any cleanup: guests, the uploader and the host.
  assert.equal((await api(`/api/photo-album/photos/${ePhoto.id}`, { token: e2.token })).status, 404);
  assert.equal((await hostImage(ePhoto.id)).status, 404, "the host can't open it either");
  assert.ok(!(await host("/api/admin/guest-photos")).body.photos.some((p) => p.id === ePhoto.id), "nor see it in the list");
  assert.equal((await review(ePhoto.id, { action: "remove" })).status, 404, "nor change it");
  // Cleanup (the scheduled job's, scoped to this run): the image goes, the record stays while uploads are open.
  const keep = await sql.query("select (select count(*)::int from bookings where dinner_id = any($1::uuid[])) bookings, (select count(*)::int from payments p join bookings b on b.id = p.booking_id where b.dinner_id = any($1::uuid[])) payments", [me.dinners]);
  const c1 = await cleanupGuestPhotos(sql, VENUE);
  assert.ok(c1.emptied >= 1 && c1.removed === 0);
  assert.deepEqual(await live(ePhoto.id), { has_image: false, bytes: 0 }, "image deleted, record kept");
  const vE = await view(e1.token);
  assert.deepEqual([vE.uploadsOpen, vE.allowance.used, vE.mine, vE.album], [true, 1, [], []], "the booking's one upload stays used; nothing is shown");
  const again = await upload(e1.token, { bytes: P2 });
  assert.deepEqual([again.status, again.body.code, /expired/.test(again.body.error)], [409, "one_per_booking", true], "no second photo while uploads are open");
  const retry = await upload(e1.token, { id: ePhoto.id, bytes: P1 });
  assert.deepEqual([retry.status, retry.body.code], [409, "one_per_booking"], "a late retry of the original upload saves nothing");
  assert.deepEqual([await count("booking_id = $1", [e1.id]), await live(ePhoto.id)], [1, { has_image: false, bytes: 0 }], "still one record, no image");
  // Once the upload window has closed, cleanup deletes the record too.
  await sql.query("update dinners set starts_at = starts_at - interval '32 days' where id = $1", [E]);
  await sql.query("update guest_photos set uploaded_at = uploaded_at - interval '32 days' where dinner_id = $1", [E]);
  const c2 = await cleanupGuestPhotos(sql, VENUE);
  assert.ok(c2.removed >= 1);
  assert.equal(await count("id = $1", [ePhoto.id]), 0, "record deleted after the window closed");
  assert.deepEqual(await sql.query("select (select count(*)::int from bookings where dinner_id = any($1::uuid[])) bookings, (select count(*)::int from payments p join bookings b on b.id = p.booking_id where b.dinner_id = any($1::uuid[])) payments", [me.dinners]), keep, "bookings and payments untouched");
  // Uploads and album views clean up too (the preview has no scheduled job), within their pool.
  const X = pub.id;
  assert.equal((await review(X, { action: "approve" })).status, 200);
  await age(X, "30 days 1 minute");
  await view(other.token);
  assert.deepEqual(await live(X), { has_image: false, bytes: 0 }, "an album view deleted the expired image");
  console.log("✓ expiry: shown a minute before 30 days; at 30 days hidden at once for guests and the host (list, image, actions); cleanup deletes the image and keeps the record while uploads are open, so the booking's one upload stays used (a new photo and a late retry of the original are both refused, nothing saved); once uploads close cleanup deletes the record; album views clean up too; bookings and payments untouched");

  // 11. A booking or dinner with a photo can't be deleted (no cascade).
  const kept = (await sql.query("select booking_id from guest_photos where dinner_id = $1 limit 1", [A]))[0].booking_id;
  await assert.rejects(sql.query("delete from bookings where id = $1", [kept]), /foreign key/);
  await assert.rejects(sql.query("delete from dinners where id = $1", [A]), /foreign key/);
  console.log("✓ a booking or dinner with a photo can't be deleted (no cascade)");

  // 12. Runs are isolated: another run's expired photo survives this run's uploads, album views and scoped cleanup, and
  // this run's teardown; then that run's teardown removes exactly its own rows.
  const other3 = (neighbour = run(`${RUN}-neighbour`));
  const N = await dinner(1, other3), bN = await booking(N, "Neighbour", 2, {}, other3);
  const [nPhoto] = await sql.query(
    `insert into guest_photos (id, dinner_id, booking_id, content_type, bytes, data, uploaded_at)
     values (gen_random_uuid(), $1, $2, 'image/jpeg', $3, decode($4, 'base64'), now() - interval '31 days') returning id`,
    [N, bN.id, P1.length, P1.toString("base64")]);
  // Out-of-run bookings are refused by the test Worker before the album handler runs: the other run's booking, and a
  // booking on a dinner with this run's own label that was never registered. Neither creates or changes any row.
  const ghostDinner = (await sql.query(
    `insert into dinners (starts_at, venue, capacity, price_fils, status) values (now() - interval '1 day', $1, 10, 26000, 'draft') returning id`, [VENUE]))[0].id;
  me.dinners.push(ghostDinner); // removed with this run, never registered
  const ghost = await booking(ghostDinner, "Ghost", 1);
  const everything = async () => (await sql.query(
    `select count(*)::int as n, md5(coalesce(string_agg(id::text || status || bytes || coalesce(md5(data), '-') || uploaded_at, ',' order by id), '')) as sig from guest_photos`))[0];
  const beforeOut = await everything();
  for (const [who, t] of [["another run's booking", bN.token], ["an unregistered dinner's booking", ghost.token]]) {
    const v = await api("/api/photo-album", { token: t });
    const up = await upload(t, { bytes: P2 });
    const im = await api(`/api/photo-album/photos/${nPhoto.id}`, { token: t });
    assert.deepEqual([v.status, v.body.code, up.status, up.body.code, im.status], [403, "not_a_fixture", 403, "not_a_fixture", 403], who);
  }
  assert.deepEqual(await everything(), beforeOut, "no guest photo row was created or changed");
  const realReg = await fetch(`${BASE}/api/__album-test/register`, { method: "POST", body: JSON.stringify({ dinnerId: N, pool: "run" }) });
  assert.equal(realReg.status, 403, "a dinner with another label can't be registered");
  const late = await booking(B, "Late", 1);
  assert.equal((await upload(late.token, { bytes: P3 })).status, 201, "a test upload");
  await view(late.token);
  await cleanupGuestPhotos(sql, VENUE);
  assert.deepEqual(await live(nPhoto.id), { has_image: true, bytes: P1.length }, "the other run's expired photo survived the test upload, view and cleanup");
  await teardown(me);
  assert.deepEqual(await live(nPhoto.id), { has_image: true, bytes: P1.length }, "and this run's teardown");
  await teardown(other3);
  assert.equal(await count("dinner_id = $1", [N]), 0);
  await teardown(quota);
  console.log(`✓ runs are isolated (run ${RUN}): the test Worker refused another run's booking and a booking on an unregistered dinner (view, upload and image all 403 before the handler; no guest photo row created or changed) and wouldn't register another run's dinner; another run's expired photo kept its image through this run's upload, album view, cleanup and teardown; each teardown removed exactly its own rows`);

  // 13. Teardown is one transaction per run. Run a's booking owns a photo filed under run b's dinner, so a's teardown
  // can't delete that booking: a rolls back completely and is reported; b still cleans up (taking that photo with it);
  // a retry then removes a.
  const ra = run(`${RUN}-a`), rb = run(`${RUN}-b`);
  moreRuns.push(ra, rb);
  const DA = await dinner(1, ra), DB = await dinner(1, rb);
  const a1 = await booking(DA, "Amal", 1, {}, ra), a2 = await booking(DA, "Aziz", 1, {}, ra), b1 = await booking(DB, "Basel", 1, {}, rb);
  // Runs a and b aren't this run's fixtures, so the test Worker would refuse their uploads: their photos go in directly.
  for (const [d, bk, img] of [[DA, a1, P1], [DB, b1, P2]])
    await sql.query(`insert into guest_photos (id, dinner_id, booking_id, content_type, bytes, data) values (gen_random_uuid(), $1, $2, 'image/jpeg', $3, decode($4, 'base64'))`,
      [d, bk.id, img.length, img.toString("base64")]);
  await sql.query(`insert into guest_photos (id, dinner_id, booking_id, content_type, bytes, data) values (gen_random_uuid(), $1, $2, 'image/webp', $3, decode($4, 'base64'))`,
    [DB, a2.id, WEBP.length, WEBP.toString("base64")]);
  const rows = async (d) => (await sql.query(
    `select (select count(*)::int from dinners where id = $1) dinners, (select count(*)::int from bookings where dinner_id = $1) bookings,
            (select count(*)::int from payments p join bookings b on b.id = p.booking_id where b.dinner_id = $1) payments,
            (select count(*)::int from guest_photos where dinner_id = $1) photos`, [d]))[0];
  const aBefore = await rows(DA);
  const failedRuns = await removeRuns(sql, [ra, rb]);
  assert.deepEqual(failedRuns.map((f) => f.id), [ra.id], "only run a failed, and it is named");
  assert.match(failedRuns[0].error, /foreign key/);
  assert.deepEqual(await rows(DA), aBefore, "run a rolled back completely: its photo, payments, bookings and dinner are all still there");
  assert.deepEqual(await rows(DB), { dinners: 0, bookings: 0, payments: 0, photos: 0 }, "run b cleaned up");
  assert.match(recoveryNote(failedRuns), new RegExp(`${ra.id}.*rolled back.*--remove ${ra.id}`, "s"));
  assert.deepEqual(await removeRuns(sql, [ra]), [], "the retry removed run a");
  assert.deepEqual(await rows(DA), { dinners: 0, bookings: 0, payments: 0, photos: 0 });
  assert.deepEqual(await otherData(), before, "other dinners, bookings, payments, the homepage album, photo permissions and other guest photos unchanged");
  console.log(`✓ teardown is one transaction per run: run ${ra.id} failed (a foreign key), rolled back completely and was named; run ${rb.id} still cleaned up; the retry removed ${ra.id}; everything outside the runs is unchanged (checksums)`);

  ok = true;
  console.log("\nAll photo album checks passed.");
} catch (e) {
  console.error(`✗ ${e.message}`);
  if (e.actual !== undefined || e.expected !== undefined) console.error("  actual:", JSON.stringify(e.actual), " expected:", JSON.stringify(e.expected));
  console.error(e.stack?.split(/\r?\n/).find((l) => l.includes("verify-album.mjs")) ?? "");
  const logs = await fetch(`${BASE}/cdn-cgi/local/explorer/api/local/observability/query`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ sql: "SELECT level, message FROM logs WHERE level IN ('warn', 'error') ORDER BY ts_ms DESC LIMIT 10" }) })
    .then((r) => r.json()).then((j) => j.result?.rows ?? []).catch(() => []);
  for (const [level, message] of logs) console.error(`  worker ${level}: ${String(message).slice(0, 300)}`);
} finally {
  let note = "";
  // Every run is removed on its own; a failure in one doesn't stop the others.
  const failed = await removeRuns(sql, [me, neighbour, quota, ...moreRuns].filter(Boolean)).catch((e) => [{ id: RUN, error: e.message }]);
  if (failed.length) { ok = false; console.error(recoveryNote(failed)); }
  worker.kill(); auth.close();
  try { execSync(`taskkill /pid ${worker.pid} /T /F`, { stdio: "ignore" }); } catch {}
  // wrangler (and its workerd) can outlive the shell that started it: stop this run's by its own storage folder.
  try {
    execSync(`powershell -NoProfile -Command "Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'node.exe' -and $_.CommandLine -like '*${persist.replace(/'/g, "''")}*' } | ForEach-Object { taskkill /pid $_.ProcessId /T /F }"`, { stdio: "ignore" });
  } catch {}
  await new Promise((r) => setTimeout(r, 1500));
  if (listener(PORT)) note += ` (a process still listens on ${PORT})`;
  try { rmSync(persist, { recursive: true, force: true, maxRetries: 20, retryDelay: 500 }); } catch (e) { note += ` (local folder ${persist} left: ${e.code})`; }
  if (!failed.length) console.log(`Cleanup: run ${RUN}: its dinners, bookings, payments and photos removed${note}.`);
  process.exit(ok ? 0 : 1);
}
