// Test-only Worker entry for the photo album checks on the shared database (npm run verify:album). Only the checks start
// it (`wrangler dev scripts/album-test-worker.js`); every deploy builds src/worker.js, so none of this can reach a
// deployed Worker, whatever variables an environment has. It wraps the real Worker and changes two things for guest
// album requests (views, images, uploads):
// 1. Only bookings of fixture dinners this run has registered get through. The checks register each fixture dinner as
//    they create it (POST /api/__album-test/register); a dinner is accepted only if it is a draft labelled with one of
//    this run's venue labels. A request naming any other booking is refused (403, code not_a_fixture) before the album
//    handler runs, so it can't create, change or clean up anything. A request that names no booking at all goes on to
//    the handler, which refuses it before touching the database.
// 2. The storage pool is the registered fixture's own, so uploads' cleanup and quota never touch or count anyone
//    else's photos.
// - ALBUM_TEST_SCOPE: the run's venue label (required). Its pool's cap is the site's 100 MB.
// - ALBUM_TEST_QUOTA_SCOPE / ALBUM_TEST_QUOTA_CAP: a second label with a small cap, for the quota checks.
// The registry lives in memory: if wrangler restarts the Worker, it is empty and every request is refused (fails closed).
import { neon } from "@neondatabase/serverless";
import worker, { photoAlbum, ALBUM_SITE } from "../src/worker.js";

const json = (data, status) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
const registered = new Map(); // dinner id -> "run" | "quota"

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const isRegister = url.pathname === "/api/__album-test/register";
    if (!isRegister && !url.pathname.startsWith("/api/photo-album")) return worker.fetch(req, env, ctx);
    if (!env.ALBUM_TEST_SCOPE) return json({ error: "ALBUM_TEST_SCOPE is required: the checks' requests stay in their own fixtures" }, 500);
    const labels = { run: env.ALBUM_TEST_SCOPE, quota: env.ALBUM_TEST_QUOTA_SCOPE };
    try {
      const sql = neon(env.DATABASE_URL);
      if (isRegister) {
        if (req.method !== "POST") return json({ error: "POST only" }, 405);
        const { dinnerId, pool } = (await req.json().catch(() => null)) ?? {};
        const [d] = labels[pool] && /^[0-9a-f-]{36}$/.test(dinnerId ?? "") ? await sql.query("select venue, status from dinners where id = $1", [dinnerId]) : [];
        if (!d || d.venue !== labels[pool] || d.status !== "draft") return json({ error: "Only this run's draft fixture dinners can be registered", code: "not_a_fixture" }, 403);
        registered.set(dinnerId, pool);
        return json({ registered: dinnerId, pool }, 200);
      }
      const bookingId = /^([0-9a-f-]{36})\./.exec(req.headers.get("x-album-token") ?? "")?.[1];
      let pool = ALBUM_SITE; // unused: a request without a booking is refused by the handler before any query
      if (bookingId) {
        const [b] = await sql.query("select b.dinner_id, d.venue from bookings b join dinners d on d.id = b.dinner_id where b.id = $1", [bookingId]);
        const name = b && registered.get(b.dinner_id);
        if (!name || b.venue !== labels[name]) return json({ error: "This booking isn't a registered fixture of this run", code: "not_a_fixture" }, 403);
        pool = name === "quota" ? { scope: labels.quota, cap: Number(env.ALBUM_TEST_QUOTA_CAP) } : { scope: labels.run, cap: ALBUM_SITE.cap };
      }
      return await photoAlbum(req, url.pathname, sql, env, url, pool);
    } catch (e) {
      console.error(e);
      return json({ error: "Server error" }, 500);
    }
  },
};
