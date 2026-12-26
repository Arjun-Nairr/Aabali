// Apply db/schema.sql to the database in .dev.vars and, with --seed, add development dinners.
// Usage: npm run db:setup            (schema only, safe to re-run)
//        npm run db:setup -- --seed  (schema + dev dinners if none exist + sample menus for dev dinners without one)
//        npm run db:setup -- --fixtures  (replace the development booking and payment fixtures, see below)
//        npm run db:setup -- --album     (only db/album.sql: the photo album tables)
//        npm run db:setup -- --public-album  (only db/public-album.sql: publish dates and the Photo Album's starting order)
//        add --db <VAR> to use another database address from .dev.vars, e.g. --db PRODUCTION_DATABASE_URL (schema or album
//        files only), so DATABASE_URL, which local development and the checks write to, never points at production
//        add --test to target TEST_DATABASE_URL (the disposable test branch) instead of DATABASE_URL
import { readFileSync } from "node:fs";
import { neon } from "@neondatabase/serverless";

// The album migration is always its own step: refuse it with other changes before reading settings or connecting.
const mixed = ["--seed", "--fixtures"].filter((f) => process.argv.includes(f));
const at = process.argv.indexOf("--db"), named = at < 0 ? null : process.argv[at + 1] ?? "";
if (named !== null && (mixed.length || process.argv.includes("--test") || !/^\w+$/.test(named))) {
  console.error("--db needs a variable name and can't be combined with --seed, --fixtures or --test (nothing was changed).");
  process.exit(1);
}
const alone = ["--album", "--public-album"].find((f) => process.argv.includes(f));
if (alone && mixed.length) {
  console.error(`${alone} runs alone: remove ${mixed.join(" and ")} (nothing was changed; no database was contacted).`);
  process.exit(1);
}
const vars = Object.fromEntries(
  readFileSync(new URL("../.dev.vars", import.meta.url), "utf8")
    .split(/\r?\n/).filter((l) => /^\w+=/.test(l)).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).trim()]),
);
const key = named ?? (process.argv.includes("--test") ? "TEST_DATABASE_URL" : "DATABASE_URL");
if (!vars[key]) throw new Error(`${key} missing from .dev.vars`);
const sql = neon(vars[key]);
console.log(`Target: ${key} (${new URL(vars[key]).hostname.split(".")[0]})`);

// Strip -- comments first (they may contain ';'), then run one statement at a time.
// ponytail: naive split on ';', fine while the SQL files have no functions or string literals containing ';'.
// --album applies only db/album.sql (the photo album tables); the plain run never does, so the album migration is
// always a separate, deliberate step.
// The album file runs as one transaction (all or nothing), and a `do $$ ... $$` block stays one statement.
const statements = (file) => readFileSync(new URL(`../db/${file}`, import.meta.url), "utf8").replace(/--.*$/gm, "")
  .split("$$").map((part, i) => (i % 2 ? part : part.replaceAll(";", "\u0000"))).join("$$")
  .split("\u0000").map((s) => s.trim()).filter(Boolean);
if (alone) {
  const file = alone === "--album" ? "album.sql" : "public-album.sql";
  await sql.transaction((tx) => statements(file).map((s) => tx.query(s)));
  console.log(`${file} applied (one transaction).`);
  // Notices don't come back over HTTP, so show the album as it now stands.
  if (alone === "--public-album") console.log("Album now:", (await sql.query("select file from album_photos order by position")).map((r) => r.file).join(", "));
} else {
  for (const stmt of statements("schema.sql")) await sql.query(stmt);
  console.log("schema.sql applied.");
}

if (process.argv.includes("--seed")) {
  const [{ n }] = await sql.query("select count(*)::int as n from dinners");
  if (n > 0) console.log(`Dinner seed skipped: ${n} dinners already exist.`);
  else await seedDinners();
  // Sample menus for the development dinners only (never for dinners the host created).
  const menus = await sql.query(
    `insert into menu_items (dinner_id, position, course, name, description)
     select d.id, m.position, m.course, m.name, m.description from dinners d
     cross join (values
       (1, 'To share', 'Vine leaves', 'Rice and herbs slow-cooked with lemon, finished with pomegranate'),
       (2, 'First', 'Macarona', 'Baked pasta with spiced minced meat, the way it is made at home'),
       (3, 'Main', 'Chicken machboos', 'Spiced rice with dried lime, slow-cooked chicken and daqoos'),
       (4, 'Sweet', 'Luqaimat', 'Crisp dumplings with date syrup and sesame')
     ) as m(position, course, name, description)
     where d.arrival_details like 'Development data%'
       and not exists (select 1 from menu_items x where x.dinner_id = d.id)
     returning dinner_id`);
  console.log(`Sample menus added to ${new Set(menus.map((r) => r.dinner_id)).size} development dinner(s).`);
  // Starting album: the four photos the homepage sequence was designed with. DSC05418 shows guests, so it stays off the
  // public page until the host confirms their permission.
  const album = await sql.query(
    `insert into album_photos (position, file, caption, alt, published)
     select * from (values
       (1, 'dsc05402', 'Places set, candles lit', 'A place setting with a printed card on the plate, candles and glasses', true),
       (2, 'dsc05394', 'Every plate goes out together', 'The host plating baked pasta onto rows of white plates', true),
       (3, 'dsc05418', 'The table fills and gets louder', 'Guests talking along the candlelit table under strung lights', true),
       (4, 'dsc05437', 'And then something sweet', 'Plates of crisp pastry rolls with pomegranate seeds', true)
     ) as a(position, file, caption, alt, published)
     where not exists (select 1 from album_photos) returning file`);
  console.log(album.length ? `Album seeded with ${album.length} photos.` : "Album seed skipped: the album already has photos.");
}

if (process.argv.includes("--fixtures")) await seedFixtures();

// Ticket 06: development bookings with every payment state the host dashboard shows, until Ziina is connected
// (Ticket 12). Fixture bookings have token_hash 'fixture-N' (never a real SHA-256) and @fixtures.aabali.test addresses; re-running replaces them. Payments are marked
// test and have no Ziina id, so the scheduled reconcile never touches them. Holds last 6 hours so they stay visible.
async function seedFixtures() {
  const old = "select id from bookings where token_hash like 'fixture-%'";
  await sql.query(`delete from payments where booking_id in (${old})`);
  const gone = await sql.query("delete from bookings where token_hash like 'fixture-%' returning id");
  const [dec, jan] = await sql.query(
    "select id, price_fils from dinners where arrival_details like 'Development data%' and status = 'published' and starts_at > now() order by starts_at limit 2");
  if (!dec || !jan) return console.log("Fixtures skipped: needs two upcoming published development dinners (run --seed).");
  const N = (name, allergies = [], diet = "No restriction", notes = "") => ({ name, allergies, diet, notes });
  const set = [
    [dec, "confirmed", "completed", "confirmed", null, [N("Leila Haddad", ["Nuts"], "Vegetarian"), N("Omar Haddad")]],
    [dec, "confirmed", "completed", "confirmed", null, [N("Sara Al Mansoori", [], "Pescatarian"), N("Maya Khoury", ["Gluten", "Dairy"]), N("Rami Khoury", [], "Halal only")]],
    [dec, "confirmed", "completed", "confirmed", null, [N("Daniel Okafor", ["Shellfish"], "Other (add a note)", "No raw onion, please")]],
    [dec, "confirmed", "completed", "confirmed", null, [N("Hessa Al Suwaidi", ["Sesame", "Egg"], "Vegan", "Celebrating a birthday")]],
    [dec, "held", "pending", null, null, [N("Noor Saleh"), N("Karim Saleh", ["Nuts"])]],
    [dec, "held", "requires_payment_instrument", null, null, []],
    [dec, "held", "failed", null, null, [N("Priya Raman", [], "Vegetarian")]],
    [dec, "released", "completed", "refund_needed", "Seats were no longer available when the late payment arrived", [N("Yousef Darwish"), N("Mariam Darwish", ["Dairy"])]],
    [jan, "confirmed", "completed", "confirmed", null, [N("Aisha Rahman", ["Nuts", "Sesame"], "Halal only"), N("Zayd Rahman")]],
    [jan, "confirmed", "completed", "confirmed", null, [N("Tom Becker", [], "Vegetarian", "Sits near the door if possible")]],
  ];
  for (const [i, [d, status, pay, resolution, note, guests]] of set.entries()) {
    const seats = Math.max(guests.length, 1), booker = guests[0]?.name ?? null; // no details yet: like a hold before the guest step
    const [b] = await sql.query(
      `insert into bookings (dinner_id, seats, unit_price_fils, status, hold_expires_at, token_hash, booker_name, booker_email, booker_phone, confirmed_at)
       values ($1, $2, $3, $4, now() + interval '6 hours', $5, $6, $7, '+971 50 000 00' || lpad($8::text, 2, '0'),
               case when $4 = 'confirmed' then now() end) returning id`,
      [d.id, seats, d.price_fils, status, `fixture-${i}`, booker, booker && `booker${i + 1}@fixtures.aabali.test`, booker && i + 1]);
    for (const [n, g] of guests.entries())
      await sql.query("insert into booking_guests (booking_id, seat_no, name, allergies, diet, notes) values ($1, $2, $3, $4, $5, $6)",
        [b.id, n + 1, g.name, g.allergies, g.diet, g.notes]);
    const [p] = await sql.query(
      "insert into payments (booking_id, amount_fils, test, status, resolution, note) values ($1, $2, true, $3, $4, $5) returning id",
      [b.id, seats * d.price_fils, pay, resolution, note]);
    if (resolution === "confirmed") await sql.query("update bookings set confirmed_payment_id = $2 where id = $1", [b.id, p.id]);
  }
  console.log(`Fixtures: removed ${gone.length} old, added ${set.length} bookings across two development dinners.`);
}

async function seedDinners() {
  // Development data only: venue, dates and prices are not confirmed.
  const venue = "Mishka", address = "Mishka, Al Quds Street, Dubai"; // public label, private address (Ticket 12)
  const arrival = "Development data. Arrival details are shared after booking.";
  const at = (days) => `${new Date(Date.now() + days * 864e5).toISOString().slice(0, 10)}T19:30:00+04:00`;
  await sql.query(
    `insert into dinners (starts_at, venue, address, capacity, price_fils, arrival_details, status) values
      ($4, $1, $3, 32, 26000, $2, 'published'),
      ($5, $1, $3, 32, 26000, $2, 'draft'),
      ($6, $1, $3, 24, 28000, $2, 'published'),
      ($7, $1, $3, 32, 26000, $2, 'published')`,
    [venue, arrival, address, at(14), at(21), at(42), at(-28)],
  );
  console.log("Seeded 4 dev dinners: 2 upcoming published, 1 draft, 1 past published.");
}
