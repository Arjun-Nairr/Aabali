// Test-only Worker entry for the public collection (Photo Album + Past dinners) with fixtures. Never deployed: every deploy
// builds src/worker.js. Start it with `wrangler dev scripts/public-album-test-worker.js` (see .claude/launch.json).
// The album tables (album_photos with published_at, photo_permissions, album_meta) live here in memory, so publishing,
// unpublishing and permission changes run through the real handlers (publicAlbum, adminAlbum, saveAlbum, servePhoto)
// without touching the shared database. Everything else goes to the real Worker. Starts from the starting order in
// db/public-album.sql; POST /api/__public-album-test/reset restores it. A wrangler restart also restores it.
import worker, { publicAlbum, adminAlbum, saveAlbum, servePhoto, sessionUser, isHost, sameOrigin } from "../src/worker.js";

const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
const ago = (min) => new Date(Date.now() - min * 60000).toISOString();
const ALT = { dsc05402: "A place setting with a printed card on the plate, candles and glasses", dsc05399: "A long candlelit table set for dinner, seen through an arch under strings of lights", dsc05410: "The long dinner table under strung lights, candles lit before guests arrive", dsc05394: "The host plating baked pasta onto rows of white plates", dsc05413: "Rows of plates of stuffed vine leaves with lemon and pomegranate", dsc05390: "The host smiling in her apron, holding two plates of baked pasta", dsc05437: "Plates of crisp pastry rolls with pomegranate seeds", dsc05418: "Guests talking along the candlelit table under strung lights" };
const SEED = [ // as db/public-album.sql
  ["dsc05399", "", 1441], ["dsc05402", "Places set, candles lit", 1], ["dsc05410", "", 0], ["dsc05394", "Every plate goes out together", 2],
  ["dsc05413", "", 1442], ["dsc05390", "", 1443], ["dsc05437", "And then something sweet", 3], ["dsc05418", "The table fills and gets louder", 1444],
];
let db;
const reset = () => {
  db = { meta: { version: 1, save_id: null }, perms: [],
    rows: SEED.map(([file, caption, min], i) => ({ position: i + 1, file, caption, alt: ALT[file], published: true, published_at: ago(min) })) };
};
reset();

// Just enough of Neon's interface for the album handlers' queries.
const sql = {
  async query(text, p = []) {
    const t = text.replace(/\s+/g, " ").trim(), mine = () => db.meta.save_id === p[0];
    if (t.startsWith("select to_jsonb(a) as r from album_photos")) return [...db.rows].sort((a, b) => a.position - b.position).map((r) => ({ r: { ...r } }));
    if (t === "select file from photo_permissions where approved") return db.perms.filter((x) => x.approved);
    if (t === "select file, approved from photo_permissions") return db.perms.map((x) => ({ ...x }));
    if (t === "select approved from photo_permissions where file = $1") return db.perms.filter((x) => x.file === p[0]);
    if (t.startsWith("select version from album_meta")) return [{ version: db.meta.version }];
    if (t.startsWith("update album_meta set version = version + 1")) { if (db.meta.version === p[0]) Object.assign(db.meta, { version: p[0] + 1, save_id: p[1] }); return []; }
    if (t.startsWith("delete from album_photos")) { if (mine()) db.rows = []; return []; }
    if (t.startsWith("insert into album_photos")) { if (mine()) db.rows = JSON.parse(p[1]).map(({ position, file, caption, alt, published, published_at }) => ({ position, file, caption, alt, published, published_at })); return []; }
    if (t.startsWith("insert into photo_permissions")) {
      if (mine()) for (const [file, approved] of Object.entries(JSON.parse(p[1]))) {
        const row = db.perms.find((x) => x.file === file);
        if (row) row.approved = approved; else db.perms.push({ file, approved });
      }
      return [];
    }
    if (t.startsWith("select version, save_id = $1 as saved")) return [{ version: db.meta.version, saved: db.meta.save_id === p[0] }];
    throw new Error(`public-album-test-worker: unexpected query: ${t.slice(0, 80)}`);
  },
  async transaction(fn) { const out = []; for (const q of fn(this)) out.push(await q); return out; },
};

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url), path = url.pathname;
    if (path === "/api/__public-album-test/reset" && req.method === "POST") { reset(); return json({ reset: true }); }
    if (path === "/api/album" && req.method === "GET") return json(await publicAlbum(sql));
    if (path.startsWith("/photos/")) return servePhoto(req, env, url, sql);
    if (path === "/api/admin/album") {
      const user = await sessionUser(req, env);
      if (!user) return json({ error: "Sign in required" }, 401);
      if (!isHost(user, env)) return json({ error: "This account is not authorised to manage dinners" }, 403);
      if (req.method === "GET") return json(await adminAlbum(sql));
      if (req.method === "PUT" && sameOrigin(req, url)) return saveAlbum(sql, await req.json().catch(() => null));
      return json({ error: "Not found" }, 404);
    }
    return worker.fetch(req, env, ctx);
  },
};
