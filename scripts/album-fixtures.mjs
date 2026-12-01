// Photo album review fixtures. Each run gets its own id: one DRAFT dinner (never public) labelled
// "DEV-ALBUM review (fixture) <run>", held three days ago at 19:30 Dubai, with fictional paid bookings (token_hash
// "dev-album-<run>-N", album-<run>-N@fixtures.aabali.test):
//   Layla Haddad  2 seats      Karim Nassar  1 seat      Huda Saleh  3 seats (no uploads)
// Prints the run id and each booking's private album link for a local Worker (SITE_URL, or --site). Photos are added
// through the album itself (stored in Neon with their records).
// Removing runs deletes exactly each run's dinner, bookings, payments and photos. Each run is removed on its own; if any
// fails, the command exits with an error naming those runs, and their rows stay for a retry. It also removes a
// verify:album run its own teardown couldn't (same ids). Other runs, and everything else, are left alone.
// Needs the album table (db/album.sql).
// Usage: npm run album:fixtures [-- --site http://127.0.0.1:8840]
//        npm run album:fixtures -- --remove <run>[,<run>]
import { readFileSync } from "node:fs";
import { createHmac, randomUUID } from "node:crypto";
import { neon } from "@neondatabase/serverless";
import { removeRuns, recoveryNote } from "./album-cleanup.mjs";

const vars = Object.fromEntries(readFileSync(new URL("../.dev.vars", import.meta.url), "utf8")
  .split(/\r?\n/).filter((l) => /^\w+=/.test(l)).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).trim()]));
const sql = neon(vars.DATABASE_URL);
const arg = (name) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined);
const LABEL = "DEV-ALBUM review (fixture)";

const remove = arg("--remove");
if (remove !== undefined) {
  const ids = (remove ?? "").split(",").filter(Boolean);
  if (!ids.length || !ids.every((id) => /^[0-9a-f]{8}(-[a-z0-9]+)?$/.test(id))) throw new Error("Give the run id(s) printed when the fixtures were made: --remove <run>[,<run>]");
  // A run made here, or one a verify:album run couldn't remove (its labels). Draft dinners only.
  const runs = [];
  for (const id of ids)
    runs.push({ id, dinners: (await sql.query("select id from dinners where venue = any($1::text[]) and status = 'draft'", [[`${LABEL} ${id}`, `VERIFY-ALBUM-${id}`]])).map((r) => r.id) });
  const failed = await removeRuns(sql, runs);
  for (const r of runs) if (!failed.some((f) => f.id === r.id)) console.log(`Run ${r.id}: removed (or had no fixtures left).`);
  if (failed.length) { console.error(recoveryNote(failed)); process.exit(1); }
  process.exit(0);
}

const RUN = randomUUID().slice(0, 8);
const site = (arg("--site") ?? vars.SITE_URL ?? "http://localhost:8787").replace(/\/$/, "");
const [d] = await sql.query(
  `insert into dinners (starts_at, venue, capacity, price_fils, arrival_details, status)
   values ((date_trunc('day', now() at time zone 'Asia/Dubai') - interval '3 days' + interval '19 hours 30 minutes') at time zone 'Asia/Dubai',
           $1, 16, 26000, 'Fixture', 'draft') returning id`, [`${LABEL} ${RUN}`]);
const out = { run: RUN, dinner: d.id, remove: `npm run album:fixtures -- --remove ${RUN}`, bookings: {} };
for (const [i, [name, seats]] of [["Layla Haddad", 2], ["Karim Nassar", 1], ["Huda Saleh", 3]].entries()) {
  const [b] = await sql.query(
    `insert into bookings (dinner_id, seats, unit_price_fils, status, hold_expires_at, token_hash, booker_name, booker_email, confirmed_at)
     values ($1, $2, 26000, 'confirmed', now(), $3, $4, $5, now() - interval '10 days') returning id`,
    [d.id, seats, `dev-album-${RUN}-${i}`, name, `album-${RUN}-${i + 1}@fixtures.aabali.test`]);
  const [p] = await sql.query(
    "insert into payments (booking_id, ziina_id, amount_fils, test, status, resolution) values ($1, $2, $3, true, 'completed', 'confirmed') returning id",
    [b.id, `dev-album-${RUN}-${i}`, seats * 26000]);
  await sql.query("update bookings set confirmed_payment_id = $2 where id = $1", [b.id, p.id]);
  out.bookings[name.split(" ")[0]] = `${site}/album#${b.id}.${createHmac("sha256", vars.MANAGE_LINK_SECRET).update(`album:${b.id}`).digest("base64url")}`;
}
console.log(JSON.stringify(out, null, 2));
