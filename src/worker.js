// A’abali Worker: serves /api/*; everything else is a static file from public/.
import { neon } from "@neondatabase/serverless";

// API responses: never cached, never framed, never sniffed (static pages get the same from public/_headers).
const SECURITY_HEADERS = { "x-content-type-options": "nosniff", "x-frame-options": "DENY", "referrer-policy": "same-origin" };
const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...SECURITY_HEADERS } });
const err = (status, message) => json({ error: message }, status);

// Columns safe to show anyone. Arrival details stay private until booking (spec).
const PUBLIC_COLS = "id, starts_at, venue, capacity, price_fils";
// Ticket 12: `venue` is the public label (venue name or area); `address` (exact address) and `arrival_details`
// (arrival time, parking, access) are private: admin, the buyer's Manage Booking page and the arrival emails only.
const ADMIN_COLS = "id, starts_at, venue, address, capacity, price_fils, arrival_details, status, created_at, updated_at";

// Seats taken on dinner `d`: confirmed bookings plus holds that have not expired.
// Expired holds drop out by time alone, so capacity is released without a cleanup job.
const TAKEN = `(select coalesce(sum(b.seats), 0) from bookings b where b.dinner_id = d.id
  and (b.status = 'confirmed' or (b.status = 'held' and b.hold_expires_at > now())))`;

const SEAT_CAP = 6;
const HOLD_MINUTES = 15;
const ALLERGENS = ["Nuts", "Dairy", "Gluten", "Shellfish", "Egg", "Sesame"];
const DIETS = ["No restriction", "Vegetarian", "Vegan", "Pescatarian", "Halal only", "Other (add a note)"];
const OTHER_DIET = DIETS.at(-1); // needs a non-blank note
// Ticket 12: one switch for whether a payment may start. PUBLIC_PREVIEW=true always turns
// payments off. Otherwise ZIINA_TEST=true takes Ziina test payments and ZIINA_LIVE=true real ones (launch, with the
// owner's approval). Neither, or both, is off. Returns "test", "live" or null (off).
export const paymentMode = (env) => {
  const test = env.ZIINA_TEST === "true", live = env.ZIINA_LIVE === "true";
  return env.PUBLIC_PREVIEW === "true" || test === live ? null : test ? "test" : "live";
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const path = url.pathname;
    try {
      // `return await` keeps rejections from these handlers inside this try/catch.
      if (path.startsWith("/photos/")) return await servePhoto(req, env, url);
      if (path.startsWith("/api/auth/")) return await proxyAuth(req, env, url);

      // What checkout needs to know before it offers Pay (no database read).
      if (path === "/api/config" && req.method === "GET") return json({ payments: !!paymentMode(env), test: paymentMode(env) === "test", preview: env.PUBLIC_PREVIEW === "true" });

      const sql = neon(env.DATABASE_URL);

      if (path === "/api/dinners" && req.method === "GET") {
        // Published and upcoming only; seats left counts confirmed bookings and live holds.
        const rows = await sql.query(
          `select ${PUBLIC_COLS}, greatest(d.capacity - ${TAKEN}, 0)::int as seats_left, d.menu_confirmed,
                  coalesce((select json_agg(json_build_object('course', m.course, 'name', m.name, 'description', m.description)
                                            order by m.position) from menu_items m where m.dinner_id = d.id), '[]') as menu
           from dinners d where status = 'published' and starts_at > now() order by starts_at`,
        );
        return json(rows.map((d) => ({ ...publicDinner(d), seatsLeft: d.seats_left, menu: d.menu, menuConfirmed: d.menu_confirmed })));
      }

      if (path === "/api/album" && req.method === "GET") return json(await publicAlbum(sql));
      if (path.startsWith("/api/holds")) return await holds(req, path, sql, env, url);
      if (path === "/api/ziina/webhook" && req.method === "POST") return await ziinaWebhook(req, sql, env);
      if (path === "/api/manage" && req.method === "GET") return await manageBooking(req, sql, env);
      if (path === "/api/manage/cancel" && req.method === "POST") return await cancelBooking(req, sql, env, url, ctx);
      if (path === "/api/feedback" && (req.method === "GET" || req.method === "POST")) return await feedback(req, sql, env, url);
      if (path.startsWith("/api/photo-album")) return await photoAlbum(req, path, sql, env, url);

      if (path.startsWith("/api/admin/")) {
        const user = await sessionUser(req, env);
        if (!user) return err(401, "Sign in required");
        if (!isHost(user, env)) return err(403, "This account is not authorised to manage dinners");
        if (req.method !== "GET" && !sameOrigin(req, url)) return err(403, "Cross-site request refused");
        if (path.startsWith("/api/admin/guest-photos")) return await adminGuestPhotos(req, path, sql, env, url);
        return await admin(req, path, sql, user, env, ctx);
      }

      return err(404, "Not found");
    } catch (e) {
      console.error(e);
      return err(500, "Server error");
    }
  },

  // Safety net for closed tabs and missed webhooks: re-read unresolved payments from Ziina.
  // ponytail: every 30 min keeps Neon's free compute mostly asleep; tighten if confirmations need to be faster
  // without webhooks.
  async scheduled(_event, env) {
    const sql = neon(env.DATABASE_URL);
    if (env.CONFIRMATION_TEST_SCOPE) return sendDueConfirmations(sql, env, env.CONFIRMATION_TEST_SCOPE);
    const steps = { linkSecret: () => manageKey(env), // a missing or short secret stops every guest email: fail the run visibly
      payments: () => reconcile(sql, env) }; // confirms paid bookings and sends their confirmation (settle)
    // Ticket 03: retries confirmations settlement already attempted. Checks that scope the scheduled job (Tickets
    // 08-09 scopes) skip it, so they never touch other development bookings' confirmations, unless they name their
    // own dinners' venue in CONFIRMATION_RETRY_VENUE (checks only), which limits the retry to those dinners.
    const venue = env.CONFIRMATION_RETRY_VENUE || null;
    if (venue || (!env.REMINDER_TEST_SCOPE && !env.REFUND_TEST_SCOPE)) steps.confirmations = () => sendDueConfirmations(sql, env, null, venue);
    steps.hostCancellations = () => sendDueHostCancellations(sql, env); // Ticket 08: retry host cancellation emails that failed or went unanswered
    steps.owedEmails = () => sendDueOwedEmails(sql, env); // paid but not booked, or paid twice: host and guest
    steps.refundEmails = () => sendDueRefundEmails(sql, env); // guest emails for refunds that were sent
    steps.reminders = () => sendDueReminders(sql, env); // Ticket 09: 24-hour reminders
    steps.feedback = () => sendDueFeedback(sql, env); // Ticket 10: post-dinner survey emails (with the photo album link)
    if (albumOn(env)) steps.photoCleanup = () => cleanupGuestPhotos(sql); // photo album: photos 30 days after upload
    // Off unless AUTO_DELETE is "true" (production). AUTO_DELETE_TEST_VENUE (checks only) limits it to their dinners.
    if (env.AUTO_DELETE === "true") steps.autoDelete = () => deleteOldDetails(sql, env.AUTO_DELETE_TEST_VENUE || null);
    await runSteps(steps);
  },
};

// Runs every scheduled step even when an earlier one fails, then fails the run so Cloudflare's log shows it.
export async function runSteps(steps) {
  const failed = [];
  for (const [name, step] of Object.entries(steps))
    try { await step(); } catch (e) { failed.push(name); console.error("Scheduled step failed:", name, e); }
  if (failed.length) throw new Error(`Scheduled steps failed: ${failed.join(", ")}`);
}

async function admin(req, path, sql, user, env, ctx) {
  if (path === "/api/admin/me" && req.method === "GET") return json({ id: user.id, email: user.email });

  if (path === "/api/admin/dinners" && req.method === "GET") {
    const rows = await sql.query(
      `select ${ADMIN_COLS}, menu_confirmed,
              coalesce((select json_agg(json_build_object('course', m.course, 'name', m.name, 'description', m.description)
                                        order by m.position) from menu_items m where m.dinner_id = dinners.id), '[]') as menu
       from dinners order by starts_at`);
    return json(rows.map((d) => ({ ...adminDinner(d), menu: d.menu, menuConfirmed: d.menu_confirmed })));
  }

  if (path === "/api/admin/dinners" && req.method === "POST") {
    const body = await req.json().catch(() => null), v = validate(body);
    if (v.error) return err(400, v.error);
    // The dashboard names the new dinner, so saving again after a lost answer updates that draft instead of adding a second.
    const [row] = await sql.query(
      `insert into dinners (starts_at, venue, address, capacity, price_fils, arrival_details, id)
       values ($1, $2, $3, $4, $5, $6, coalesce($7::uuid, gen_random_uuid()))
       on conflict (id) do update set starts_at = excluded.starts_at, venue = excluded.venue, address = excluded.address,
         capacity = excluded.capacity, price_fils = excluded.price_fils, arrival_details = excluded.arrival_details, updated_at = now()
         where dinners.status = 'draft' and not exists (select 1 from bookings b where b.dinner_id = dinners.id)
       returning ${ADMIN_COLS}`,
      [v.startsAt, v.venue, v.address, v.capacity, v.priceFils, v.arrivalDetails, UUID.test(body.id ?? "") ? body.id : null],
    );
    return row ? json(adminDinner(row), 201) : err(409, "This dinner was already created. Reload the page to see it.");
  }

  const mm = path.match(/^\/api\/admin\/dinners\/([0-9a-f-]{36})\/menu$/);
  if (mm && req.method === "PUT") return saveMenu(sql, mm[1], await req.json().catch(() => null));

  // Ticket 10: mark or undo a whole-group no-show
  const ns = path.match(/^\/api\/admin\/dinners\/([0-9a-f-]{36})\/bookings\/([0-9a-f-]{36})\/no-show$/);
  if (ns && req.method === "POST" && UUID.test(ns[1]) && UUID.test(ns[2])) return setNoShow(req, sql, ns[1], ns[2]);

  // Late cancellations agreed with the guest, and refunds the host has sent in Ziina.
  const ca = path.match(/^\/api\/admin\/dinners\/([0-9a-f-]{36})\/bookings\/([0-9a-f-]{36})\/(cancel|refunded|extra-refunded|resend|details)$/);
  if (ca && ca[3] === "details" && req.method === "PUT") return editBooking(sql, env, ca[1], ca[2], await req.json().catch(() => null));
  if (ca && ca[3] === "resend" && req.method === "POST") return resendConfirmation(sql, env, ca[1], ca[2]);
  if (ca && ca[3] !== "details" && req.method === "POST" && UUID.test(ca[1]) && UUID.test(ca[2]))
    return ca[3] === "cancel" ? hostCancel(sql, env, ctx, ca[1], ca[2])
      : ca[3] === "extra-refunded" ? markExtraRefunded(sql, ca[1], ca[2], await req.json().catch(() => null), user) : markRefunded(sql, env, ctx, ca[1], ca[2], user);

  // Find a booking by the reference a guest quotes ("AB-3E9C303B", any case, with or without "AB-").
  if (path === "/api/admin/bookings" && req.method === "GET") {
    const hex = (new URL(req.url).searchParams.get("ref") ?? "").trim().toLowerCase().replace(/^ab-?/, "");
    if (!/^[0-9a-f]{8}$/.test(hex)) return err(400, "Enter the 8-character reference, like AB-3E9C303B");
    // `listed` uses the same rule as the dinner's booking list (dinnerBookings), so the dashboard only offers to open a
    // booking it can show; expired and released holds are explained instead.
    const rows = await sql.query(
      `select b.id, b.dinner_id, b.status, b.booker_name, b.seats, b.hold_expires_at, b.hold_expires_at > now() as live,
              (select status from payments where booking_id = b.id order by ${MAIN_PAYMENT} limit 1) as pay_status,
              (select count(*)::int from payments where booking_id = b.id and ${OWED}) as refunds,
              (select count(*)::int from payments where booking_id = b.id and refunded_at is not null) as refunded,
              (select ${REFUND_STATE} from refunds r where r.booking_id = b.id) as cancel_refund
       from bookings b where b.id::text like $1 order by b.created_at`, [`${hex}%`]);
    return json(rows.map((b) => ({ id: b.id, reference: bookingRef(b.id), dinnerId: b.dinner_id, bookerName: b.booker_name, seats: b.seats,
      status: b.status === "held" && !b.live ? "expired" : b.status, holdExpiresAt: new Date(b.hold_expires_at).toISOString(),
      payment: paymentOf(b), listed: ["confirmed", "cancelled"].includes(b.status) || (b.status === "held" && b.live) || b.refunds > 0 || b.refunded > 0 || b.pay_status === "pending" })));
  }

  const bm = path.match(/^\/api\/admin\/dinners\/([0-9a-f-]{36})\/bookings$/);
  if (bm && req.method === "GET") return dinnerBookings(sql, bm[1]);

  // Ticket 11: GET .../cash, POST .../expenses, PUT and DELETE .../expenses/:id
  const cm = path.match(/^\/api\/admin\/dinners\/([0-9a-f-]{36})\/(cash|expenses)(?:\/([0-9a-f-]{36}))?$/);
  if (cm) return dinnerCash(req, sql, cm[1], cm[2], cm[3]);

  if (path === "/api/admin/album" && req.method === "GET") return json(await adminAlbum(sql));
  if (path === "/api/admin/album" && req.method === "PUT") return saveAlbum(sql, await req.json().catch(() => null));

  const m = path.match(/^\/api\/admin\/dinners\/([0-9a-f-]{36})(\/publish)?$/);
  if (m && req.method === "PUT" && !m[2]) {
    const body = await req.json().catch(() => null), v = validate(body);
    if (v.error) return err(400, v.error);
    return updateDinner(sql, m[1], v, null, body);
  }

  // A draft nobody has booked can be deleted (its menu and expenses go with it). Anything else stays.
  if (m && req.method === "DELETE" && !m[2] && UUID.test(m[1])) {
    const [gone] = await sql.query(
      "delete from dinners d where d.id = $1 and d.status = 'draft' and not exists (select 1 from bookings b where b.dinner_id = d.id) returning d.id", [m[1]]);
    return gone ? new Response(null, { status: 204 }) : err(409, "Only a draft without bookings can be deleted.");
  }

  // Publish / unpublish. The dashboard sends the form's current values with it, so the values saved and the
  // status change happen in one UPDATE: unsaved edits are never discarded and stale values are never published.
  if (m && req.method === "POST" && m[2]) {
    const body = await req.json().catch(() => null);
    if (typeof body?.published !== "boolean") return err(400, "Send { published: true | false }");
    let v = {};
    if (body.dinner !== undefined) {
      v = validate(body.dinner);
      if (v.error) return err(400, v.error);
    }
    return updateDinner(sql, m[1], v, body.published ? "published" : "draft", body);
  }

  return err(404, "Not found");
}

// Save (status = null keeps the current status) and Publish/Unpublish share this. Same locking protocol as hold
// creation: lock the dinner row first, then count seats taken in a later statement (fresh snapshot after the lock),
// so a capacity cut and a new hold can never both succeed past capacity. Publishing also needs a future start time.
// Nothing is written unless every check passes; the dashboard keeps the host's edits on any refusal.
// Moving (time or place) or unpublishing an upcoming dinner that has confirmed bookings or guests in checkout needs
// `confirmed`: without it the answer is a 409 with needsConfirm, and the dashboard asks the host. Nobody is told
// automatically. A dinner that already happened with guests can't be reused for a new date: they would come along.
// `updatedAt` is the version the host was editing; if the dinner changed since, nothing is saved (409 stale).
const DINNER_CHANGE = (at, venue, address, status) => ({
  moved: `date_trunc('minute', coalesce(${at}::timestamptz, d.starts_at)) <> date_trunc('minute', d.starts_at)`,
  relocated: `(coalesce(${venue}::text, d.venue) <> d.venue or (d.address <> '' and coalesce(${address}::text, d.address) <> d.address))`,
  hidden: `(d.status = 'published' and ${status}::text is not distinct from 'draft')`,
  affects: `(greatest(d.starts_at, ${at}::timestamptz) > now() and exists (select 1 from bookings b where b.dinner_id = d.id
    and (b.status = 'confirmed' or (b.status = 'held' and b.hold_expires_at > now()))))`,
  // 12 hours: tonight's dinner starting late is a move, not a reuse.
  reused: `(d.starts_at <= now() and coalesce(${at}::timestamptz > greatest(now(), d.starts_at + interval '12 hours'), false)
    and exists (select 1 from bookings b where b.dinner_id = d.id and b.status in ('confirmed', 'cancelled')))` });
// The driver's dates carry milliseconds, the column microseconds.
const STALE = (p) => `coalesce(abs(extract(epoch from d.updated_at - ${p}::timestamptz)) > 0.002, false)`;
const isoOrNull = (v) => (typeof v === "string" && !isNaN(Date.parse(v)) ? new Date(v).toISOString() : null);
const STALE_DINNER = "This dinner was changed somewhere else since you opened it, so nothing was saved.";
async function updateDinner(sql, id, v, status, body) {
  const c = DINNER_CHANGE("$3", "$4", "$8", "$2"), was = DINNER_CHANGE("$2", "$3", "$4", "$5");
  const confirmed = body.confirmed === true, base = isoOrNull(body.updatedAt);
  const [, updated, [diag]] = await sql.transaction((tx) => [
    tx.query("select id from dinners where id = $1 for update", [id]),
    tx.query(
      `update dinners d set
         starts_at = coalesce($3::timestamptz, d.starts_at), venue = coalesce($4, d.venue), capacity = coalesce($5::int, d.capacity),
         price_fils = coalesce($6::int, d.price_fils), arrival_details = coalesce($7, d.arrival_details), address = coalesce($8, d.address),
         status = coalesce($2::text, d.status), updated_at = now()
       where d.id = $1
         and ($2::text is distinct from 'published' or coalesce($3::timestamptz, d.starts_at) > now())
         and (coalesce($2::text, d.status) <> 'published' or btrim(coalesce($4, d.venue)) <> '')
         and coalesce($5::int, d.capacity) >= ${TAKEN}
         and not ${STALE("$10")} and not ${c.reused}
         and ($9::boolean or not (${c.affects} and (${c.moved} or ${c.relocated} or ${c.hidden})))
       returning ${ADMIN_COLS}`,
      [id, status, v.startsAt ?? null, v.venue ?? null, v.capacity ?? null, v.priceFils ?? null, v.arrivalDetails ?? null, v.address ?? null, confirmed, base],
    ),
    tx.query(
      `select coalesce($2::timestamptz, d.starts_at) > now() as future, coalesce($5::text, d.status) = 'published' and btrim(coalesce($3, d.venue)) = '' as no_venue, ${TAKEN}::int as taken, d.capacity, ${STALE("$6")} as stale, ${was.reused} as reused,
              ${was.affects} as affects, ${was.moved} as moved, ${was.relocated} as relocated, ${was.hidden} as hidden,
              (select count(*)::int from bookings b where b.dinner_id = d.id and b.status = 'confirmed') as booked,
              (select coalesce(sum(b.seats), 0)::int from bookings b where b.dinner_id = d.id and b.status = 'confirmed') as booked_seats,
              (select count(*)::int from bookings b where b.dinner_id = d.id and b.status = 'held' and b.hold_expires_at > now()) as holds
       from dinners d where d.id = $1`,
      [id, v.startsAt ?? null, v.venue ?? null, v.address ?? null, status, base],
    ),
  ]);
  if (updated.length) return json(adminDinner(updated[0]));
  if (!diag) return err(404, "Dinner not found");
  if (diag.stale) return json({ stale: true, error: STALE_DINNER }, 409);
  if (diag.reused) return err(409, "This dinner has already happened and has bookings, so it can’t be moved to a new date: its guests would come with it. Create a new dinner instead.");
  if (status === "published" && !diag.future)
    return err(400, "This dinner’s date and time have already passed, so it can’t be published. Change it to a future date first.");
  if (diag.no_venue) return err(400, status === "published" ? "Add the venue name or area before publishing." : "A published dinner needs a venue name or area.");
  if ((v.capacity ?? diag.capacity) >= diag.taken && !confirmed && diag.affects) {
    const people = [diag.booked && `${diag.booked} confirmed ${diag.booked === 1 ? "booking" : "bookings"} (${diag.booked_seats} ${diag.booked_seats === 1 ? "seat" : "seats"})`,
      diag.holds && `${diag.holds} ${diag.holds === 1 ? "guest" : "guests"} in checkout now`].filter(Boolean).join(" and ");
    const what = [diag.moved && "the date or time", diag.relocated && "the place"].filter(Boolean).join(" and ");
    return json({ needsConfirm: true, error: [`This dinner has ${people}.`,
      what && `You’re changing ${what}. Guests aren’t told automatically, so please contact them yourself.`,
      diag.moved && diag.booked && "Anyone who already got their reminder email won’t get another.",
      diag.hidden && "Unpublishing stops new bookings. It doesn’t cancel these bookings, refund anyone or tell the guests.",
      diag.hidden && diag.booked && "Reminder and survey emails still go out. If the dinner is off, cancel each booking before the dinner’s start time."].filter(Boolean).join(" ") }, 409);
  }
  return err(409, `Capacity can’t be lower than the ${diag.taken} ${diag.taken === 1 ? "seat" : "seats"} already held or booked for this dinner. Set it to ${diag.taken} or more.`);
}

// ---------- Seat holds (Ticket 02) ----------
// The buyer has no account: creating a hold returns a random token, and every later call for that hold must send
// it in the x-hold-token header. Only its SHA-256 hash is stored.

async function holds(req, path, sql, env, url) {
  if (path === "/api/holds" && req.method === "POST") {
    // Browsers always send Origin here: another site's page can't use its visitors to fill the tables.
    if (req.headers.has("origin") && !sameOrigin(req, url)) return err(403, "Cross-site request refused");
    const limited = await holdRateLimited(req, env);
    if (limited) return limited;
    return createHold(req, sql, env);
  }

  const p = path.match(/^\/api\/holds\/([0-9a-f-]{36})\/(pay|payment)$/);
  if (p && UUID.test(p[1])) {
    const tokenHash = await sha256(req.headers.get("x-hold-token") ?? "");
    if (p[2] === "pay" && req.method === "POST") {
      if (!sameOrigin(req, url)) return err(403, "Cross-site request refused");
      return startPayment(sql, env, url, p[1], tokenHash, await req.json().catch(() => null));
    }
    if (p[2] === "payment" && req.method === "GET") return paymentStatus(sql, env, p[1], tokenHash);
    return err(404, "Not found");
  }

  const m = path.match(/^\/api\/holds\/([0-9a-f-]{36})(\/details)?$/);
  if (!m || !UUID.test(m[1])) return err(404, "Not found");
  const id = m[1];
  const tokenHash = await sha256(req.headers.get("x-hold-token") ?? "");

  if (req.method === "GET" && !m[2]) {
    const [b] = await sql.query(
      `select b.*, b.hold_expires_at > now() as live, extract(epoch from b.hold_expires_at - now())::int as seconds_left,
              d.starts_at, d.venue, exists (select 1 from payments p where p.booking_id = b.id and p.status in ('pending', 'completed')) as paying
       from bookings b join dinners d on d.id = b.dinner_id where b.id = $1 and b.token_hash = $2`,
      [id, tokenHash],
    );
    if (!b) return err(404, "Hold not found");
    const guests = await sql.query(
      "select seat_no, name, allergies, diet, notes from booking_guests where booking_id = $1 order by seat_no", [id]);
    // paying: money may already have been sent, so checkout shows the payment page instead of starting again.
    return json({ ...holdView(b), paying: b.paying, startsAt: new Date(b.starts_at).toISOString(), venue: b.venue,
      booker: { name: b.booker_name, email: b.booker_email, phone: b.booker_phone }, guests });
  }

  if (req.method === "DELETE" && !m[2]) {
    await sql.query("update bookings set status = 'released', updated_at = now() where id = $1 and token_hash = $2 and status = 'held'", [id, tokenHash]);
    return new Response(null, { status: 204 });
  }

  if (req.method === "PUT" && m[2]) {
    const [b] = await sql.query(
      "select seats, status, hold_expires_at > now() as live from bookings where id = $1 and token_hash = $2", [id, tokenHash]);
    if (!b) return err(404, "Hold not found");
    if (b.status !== "held" || !b.live) return err(410, "Your seat hold has ended and the seats were released. Hold the seats again to continue.");
    const v = validateDetails(await req.json().catch(() => null), b.seats);
    if (v.error) return err(400, v.error);
    // Details are never saved onto an expired or released hold, even if it lapses between the check above and this write.
    const updated = await writeDetails(sql, v, "token_hash = $2 and status = 'held' and hold_expires_at > now()", [id, tokenHash]);
    if (!updated.length) return err(410, "Your seat hold has ended and the seats were released. Hold the seats again to continue.");
    // Echo the normalised details so the buyer reviews exactly what was stored.
    return json({ saved: true, seats: v.guests.length, booker: v.booker, guests: v.guests });
  }

  return err(404, "Not found");
}

// Booker and guest blocks, in one transaction. Every statement re-checks `cond` (on the bookings row; $1 is its id and $2
// the second of `ids`), so it applies as a whole or not at all.
async function writeDetails(sql, v, cond, ids) {
  const still = `exists (select 1 from bookings where id = $1 and ${cond})`;
  const [updated] = await sql.transaction((tx) => [
    tx.query(`update bookings set booker_name = $3, booker_email = $4, booker_phone = $5, updated_at = now() where id = $1 and ${cond} returning id`,
      [...ids, v.booker.name, v.booker.email, v.booker.phone]),
    tx.query(`delete from booking_guests where booking_id = $1 and ${still}`, ids),
    tx.query(
      `insert into booking_guests (booking_id, seat_no, name, allergies, diet, notes)
       select $1, g.seat_no, g.name, array(select jsonb_array_elements_text(g.allergies)), g.diet, g.notes
       from jsonb_to_recordset($3::jsonb) as g(seat_no int, name text, allergies jsonb, diet text, notes text)
       where ${still}`, [...ids, JSON.stringify(v.guests)]),
  ]);
  return updated;
}

// Audit #5: anonymous holds are rate-limited per client address (HOLD_LIMITER, wrangler.jsonc: a few per minute), and one
// connection can hold only part of a dinner at a time (CLIENT_SEATS), so a script can't keep a dinner looking sold out.
// The address is Cloudflare's CF-Connecting-IP, set at the edge (a client can't override it there). Loopback means
// `wrangler dev` on this machine (local checks and the owner test), so it is not limited; checks exercise the limits with
// a documentation address in that header.
// ponytail: someone with many networks can still do it; add Cloudflare Turnstile to holds if that ever happens.
const LOOPBACK = new Set(["127.0.0.1", "::1"]);
const holdRateLimited = (req, env) => rateLimited(req, env, "holds", "Too many seat holds from this connection. Please wait a minute and try again.");
// Sign-in and password resets use the same limiter under their own keys.
async function rateLimited(req, env, what, message) {
  const net = clientNetwork(req);
  if (!env.HOLD_LIMITER || !net) return null;
  const { success } = await env.HOLD_LIMITER.limit({ key: `${what}:${net}` });
  if (success) return null;
  return new Response(JSON.stringify({ error: message }),
    { status: 429, headers: { "content-type": "application/json", "cache-control": "no-store", "retry-after": "60", ...SECURITY_HEADERS } });
}

// Who is asking, as far as limits go. A home or server IPv6 connection owns a whole /64 block, so that block counts as one.
export function network(ip) {
  if (!ip.includes(":")) return ip;
  if (ip.includes(".")) return ip.slice(ip.lastIndexOf(":") + 1); // IPv4 written as IPv6
  const [head, tail] = ip.toLowerCase().split("::"), parts = head ? head.split(":") : [];
  if (tail !== undefined) {
    const end = tail ? tail.split(":") : [];
    while (parts.length + end.length < 8) parts.push("0");
    parts.push(...end);
  }
  return `${parts.slice(0, 4).map((x) => x.replace(/^0+(?=.)/, "")).join(":")}::/64`;
}
function clientNetwork(req) {
  const ip = req.headers.get("cf-connecting-ip");
  return !ip || LOOPBACK.has(ip) ? null : network(ip);
}
// Stored with a hold instead of the address: a keyed hash, removed a day after the hold ends (deleteOldDetails).
async function clientKey(req, env) {
  const net = clientNetwork(req);
  return net && b64url(new Uint8Array(await crypto.subtle.sign("HMAC", await manageKey(env), enc(`client:${net}`))));
}
// Seats one connection may hold on a dinner at a time: one full party, or a third of a larger dinner.
const CLIENT_SEATS = `greatest(${SEAT_CAP}, d.capacity / 3)`;

async function createHold(req, sql, env) {
  const body = await req.json().catch(() => null);
  const dinnerId = body?.dinnerId;
  const seats = Number(body?.seats);
  if (typeof dinnerId !== "string" || !UUID.test(dinnerId)) return err(400, "Choose a dinner");
  if (!Number.isInteger(seats) || seats < 1 || seats > SEAT_CAP) return err(400, `Choose between 1 and ${SEAT_CAP} seats`);
  // Checkout makes the token, so it can still release a hold whose answer it never received. `replaces` lists the tokens of
  // this buyer's earlier holds (or { token } for one), released in the same transaction (e.g. they changed the seat count).
  const token = /^[\w-]{32}$/.test(body.token ?? "") ? body.token : b64url(crypto.getRandomValues(new Uint8Array(24)));
  const tokenHash = await sha256(token);
  const earlier = (Array.isArray(body.replaces) ? body.replaces : [body.replaces?.token]).filter((t) => typeof t === "string" && t && t !== token).slice(-10);
  const replaced = await Promise.all(earlier.map(sha256));
  const client = await clientKey(req, env);

  // Seats taken, not counting the buyer's own previous holds, so changing 2 seats to 3 works when exactly 3 are free.
  // Only matching *live holds* are skipped: confirmed bookings always count, whatever tokens are sent.
  const LIVE_HOLD = "b.status = 'held' and b.hold_expires_at > now()";
  const takenExcludingOwn = (own) => `(select coalesce(sum(b.seats), 0) from bookings b where b.dinner_id = d.id
    and (b.status = 'confirmed' or (${LIVE_HOLD} and b.token_hash <> all(${own}::text[]))))`;
  const fitsClient = (own, key, n) => `(${key}::text is null or ${CLIENT_SEATS} >= ${n}::int + (select coalesce(sum(b.seats), 0) from bookings b
    where b.dinner_id = d.id and b.client_key = ${key} and ${LIVE_HOLD} and b.token_hash <> all(${own}::text[])))`;

  // Race safety: statement 1 locks the dinner row, so concurrent holds for the same dinner run one at a time.
  // Under READ COMMITTED each later statement takes a fresh snapshot after the lock is granted, so the capacity
  // check in statement 2 sees every hold committed by the buyer who got the lock first.
  // The previous hold is released only if the new one was created (statement 3), so a refused change never
  // costs the buyer the seats they already hold. The same token never makes a second hold: a resent request gets the first.
  const [, inserted, , [after], [same]] = await sql.transaction((tx) => [
    tx.query("select id from dinners where id = $1 for update", [dinnerId]),
    tx.query(
      `insert into bookings (dinner_id, seats, unit_price_fils, hold_expires_at, token_hash, client_key)
       select d.id, $2::int, d.price_fils, now() + make_interval(mins => $3::int), $4, $6 from dinners d
       where d.id = $1 and d.status = 'published' and d.starts_at > now() and d.capacity - ${takenExcludingOwn("$5")} >= $2::int
         and ${fitsClient("$5", "$6", "$2")} and not exists (select 1 from bookings where token_hash = $4)
       returning id, dinner_id, seats, unit_price_fils, status, hold_expires_at, true as live,
                 extract(epoch from hold_expires_at - now())::int as seconds_left,
                 (select starts_at from dinners where id = $1) as starts_at, (select venue from dinners where id = $1) as venue`,
      [dinnerId, seats, HOLD_MINUTES, tokenHash, replaced, client],
    ),
    tx.query(
      `update bookings set status = 'released', updated_at = now()
       where token_hash = any($1::text[]) and status = 'held' and exists (select 1 from bookings where token_hash = $2)`,
      [replaced, tokenHash],
    ),
    tx.query(
      `select d.status, d.starts_at > now() as upcoming, greatest(d.capacity - ${takenExcludingOwn("$2")}, 0)::int as seats_left,
              ${fitsClient("$2", "$3", "$4")} as fits_client
       from dinners d where d.id = $1`,
      [dinnerId, replaced, client, seats],
    ),
    tx.query(
      `select b.*, true as live, extract(epoch from b.hold_expires_at - now())::int as seconds_left, d.starts_at, d.venue
       from bookings b join dinners d on d.id = b.dinner_id where b.token_hash = $1 and b.dinner_id = $2 and b.seats = $3 and ${LIVE_HOLD}`,
      [tokenHash, dinnerId, seats]),
  ]);

  // The date and place as they are now, in case the list the buyer chose from is older.
  const made = inserted[0] ?? same;
  if (made) return json({ ...holdView(made), startsAt: new Date(made.starts_at).toISOString(), venue: made.venue, token }, 201);
  if (!after || after.status !== "published" || !after.upcoming) return err(404, "This dinner isn’t open for booking");
  if (after.seats_left >= seats && !after.fits_client)
    return json({ error: "Other seats are already being held from your internet connection. Finish that booking first, or try again in 15 minutes.", seatsLeft: after.seats_left }, 429);
  return json({
    error: after.seats_left === 0 ? "This dinner is sold out." : `Only ${after.seats_left} ${after.seats_left === 1 ? "seat is" : "seats are"} left for this dinner.`,
    seatsLeft: after.seats_left,
  }, 409);
}

const holdView = (b) => ({
  id: b.id, dinnerId: b.dinner_id, seats: b.seats, unitPriceFils: b.unit_price_fils, totalFils: b.seats * b.unit_price_fils,
  status: b.status === "held" && !b.live ? "expired" : b.status,
  expiresAt: new Date(b.hold_expires_at).toISOString(),
  secondsLeft: b.status === "held" && b.live ? Math.max(0, b.seconds_left) : 0,
});

// Phone numbers as people type or paste them: Arabic digits, dots, odd spaces and invisible direction marks.
const cleanPhone = (v) => String(v ?? "").replace(/[٠-٩۰-۹]/g, (d) => String(d.charCodeAt(0) & 15))
  .replace(/\p{Cf}/gu, "").replace(/[‐-―]/g, "-").replace(/[\s.]+/g, " ").trim();
// Booker plus exactly one guest block per held seat.
export function validateDetails(body, seats) {
  const b = body?.booker;
  if (!b || typeof b !== "object") return { error: "Add your details" };
  const name = String(b.name ?? "").trim(), email = String(b.email ?? "").trim(), phone = cleanPhone(b.phone);
  if (!name || name.length > 100) return { error: "Add your full name" };
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { error: "Add a valid email address" };
  if (!/^\+?[0-9 ()-]{6,30}$/.test(phone) || phone.replace(/\D/g, "").length < 6) return { error: "Add a valid mobile number" };
  if (!Array.isArray(body.guests) || body.guests.length !== seats) return { error: `Add one guest for each of the ${seats} seats` };
  const guests = [];
  for (const [i, g] of body.guests.entries()) {
    const gName = String(g?.name ?? "").trim();
    const allergies = Array.isArray(g?.allergies) ? [...new Set(g.allergies)] : null;
    const notes = String(g?.notes ?? "").trim();
    if (!gName || gName.length > 100) return { error: `Add a name for seat ${i + 1}` };
    if (!allergies || !allergies.every((a) => ALLERGENS.includes(a))) return { error: `Check the allergies for seat ${i + 1}` };
    if (!DIETS.includes(g?.diet)) return { error: `Choose a diet for seat ${i + 1}` };
    if (notes.length > 300) return { error: `Notes for seat ${i + 1} must be 300 characters or fewer` };
    if (g.diet === OTHER_DIET && !notes) return { error: `Seat ${i + 1} (${gName}): add a note describing the diet for the kitchen` };
    guests.push({ seat_no: i + 1, name: gName, allergies, diet: g.diet, notes });
  }
  return { booker: { name, email, phone }, guests };
}

const b64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
async function sha256(text) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(hash)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

// Host input: date + time are Dubai local (UTC+4, no daylight saving); price is AED with up to 2 decimals.
export function validate(b) {
  if (!b || typeof b !== "object") return { error: "Invalid request body" };
  const { date, time, venue = "", address = "", capacity, price, arrivalDetails = "" } = b;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date ?? "")) return { error: "Date must be YYYY-MM-DD" };
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time ?? "")) return { error: "Time must be HH:MM" };
  // Reject impossible dates such as 2026-02-30 (JS would roll them over).
  const day = new Date(`${date}T00:00:00Z`);
  if (isNaN(day) || day.toISOString().slice(0, 10) !== date) return { error: "Date is not valid" };
  const startsAt = new Date(`${date}T${time}:00+04:00`);
  const cap = Number(capacity);
  if (!Number.isInteger(cap) || cap < 1 || cap > 500) return { error: "Capacity must be a whole number from 1 to 500" };
  if (!/^\d{1,6}(\.\d{1,2})?$/.test(String(price ?? ""))) return { error: "Price must be an AED amount, e.g. 260 or 260.50" };
  const priceFils = Math.round(Number(price) * 100);
  if (priceFils < 200) return { error: "Price must be at least AED 2, the least Ziina can charge" };
  if (typeof venue !== "string" || venue.length > 200) return { error: "Venue name or area must be 200 characters or fewer" };
  if (typeof address !== "string" || address.length > 300) return { error: "Exact address must be 300 characters or fewer" };
  if (typeof arrivalDetails !== "string" || arrivalDetails.length > 4000) return { error: "Arrival details must be 4,000 characters or fewer" };
  return { startsAt: startsAt.toISOString(), venue: venue.trim(), address: address.trim(), capacity: cap, priceFils, arrivalDetails: arrivalDetails.trim() };
}

const publicDinner = (d) => ({
  id: d.id, startsAt: new Date(d.starts_at).toISOString(), venue: d.venue, capacity: d.capacity, priceFils: d.price_fils,
});
const adminDinner = (d) => ({
  ...publicDinner(d), address: d.address, arrivalDetails: d.arrival_details, status: d.status,
  createdAt: new Date(d.created_at).toISOString(), updatedAt: new Date(d.updated_at).toISOString(),
});

export const isHost = (user, env) =>
  (env.HOST_USER_IDS ?? "").split(",").map((s) => s.trim()).filter(Boolean).includes(user.id);

// Mutating admin calls must come from our own pages (the session cookie is SameSite=None).
export function sameOrigin(req, url) {
  return req.headers.get("origin") === url.origin;
}

// Ask Neon Auth who owns the session cookie. Returns { id, email } or null.
export async function sessionUser(req, env) {
  const cookie = req.headers.get("cookie");
  if (!cookie) return null;
  const r = await fetch(`${env.NEON_AUTH_URL}/get-session`, {
    headers: { cookie, origin: new URL(req.url).origin },
  });
  // Trouble at the sign-in service isn't "signed out": the dashboard then says it couldn't load instead of asking again.
  if (r.status === 429 || r.status >= 500) throw new Error(`Sign-in service answered ${r.status}`);
  if (!r.ok) return null;
  const data = await r.json().catch(() => null);
  return data?.user?.id ? { id: data.user.id, email: data.user.email } : null;
}

// Only the auth routes the host dashboard uses are forwarded; everything else (admin plugin, OAuth, account
// changes) is refused here rather than exposed through our domain. A forgotten password is reset with a code Neon Auth
// emails; it answers the same whether or not the address has an account.
// The value is the limiter each guessable route counts against (rateLimited).
// Host handoff: drop /sign-up/email once her account exists.
const LIMITED_ROUTES = { "/sign-in/email": "signin", "/sign-up/email": "signup", "/email-otp/request-password-reset": "reset", "/email-otp/reset-password": "reset" };
const AUTH_ROUTES = new Set(["GET /get-session", "POST /sign-out", ...Object.keys(LIMITED_ROUTES).map((r) => `POST ${r}`)]);

// Same-origin proxy to Neon Auth so the session cookie is first-party on our domain
// (the reverse-proxy approach in Neon's docs; avoids third-party cookie blocking).
async function proxyAuth(req, env, url) {
  const route = url.pathname.slice("/api/auth".length);
  if (!AUTH_ROUTES.has(`${req.method} ${route}`)) return err(404, "Not found");
  // We set the upstream Origin ourselves, so Neon Auth's own origin check can't see the real caller:
  // check it here before forwarding anything that changes state.
  if (req.method !== "GET" && !sameOrigin(req, url)) return err(403, "Cross-site request refused");
  const limited = LIMITED_ROUTES[route] && await rateLimited(req, env, LIMITED_ROUTES[route], "Too many tries. Please wait a minute and try again.");
  if (limited) return limited;
  const headers = new Headers();
  for (const h of ["content-type", "cookie", "accept"]) if (req.headers.has(h)) headers.set(h, req.headers.get(h));
  headers.set("origin", url.origin);
  const upstream = await fetch(env.NEON_AUTH_URL + route + url.search, {
    method: req.method,
    headers,
    body: ["GET", "HEAD"].includes(req.method) ? undefined : await req.arrayBuffer(),
    redirect: "manual",
  });
  const out = new Headers();
  for (const [k, v] of upstream.headers) if (!["set-cookie", "content-encoding", "content-length"].includes(k)) out.set(k, v);
  // Re-scope cookies to this site: drop any Domain attribute set for the upstream host.
  for (const c of upstream.headers.getSetCookie()) out.append("set-cookie", c.replace(/;\s*Domain=[^;]*/i, ""));
  return new Response(upstream.body, { status: upstream.status, headers: out });
}

// ---------- Ziina payments (Ticket 03) ----------
// The payment that speaks for a booking (b): the one that confirmed it, otherwise the latest.
const MAIN_PAYMENT = "(id = b.confirmed_payment_id) desc, created_at desc";
// The amount always comes from the stored seats × stored unit price. A booking is confirmed only by settle(), which
// reads the payment back from Ziina; webhook bodies and return-page visits are just prompts to look.

const OPEN = ["creating", "requires_payment_instrument", "requires_user_action", "pending"];
const ZIINA_STATUSES = new Set([...OPEN.slice(1), "completed", "failed", "canceled"]);

function ziina(env, path, body) {
  return fetch(`${env.ZIINA_API_URL || "https://api-v2.ziina.com/api"}${path}`, {
    method: body ? "POST" : "GET",
    headers: { authorization: `Bearer ${env.ZIINA_API_KEY}`, "content-type": "application/json" },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(ZIINA_TIMEOUT_MS),
  });
}
const ZIINA_TIMEOUT_MS = 15000;

// `shown` is the date and place on the buyer's screen ({ startsAt, venue }): they never pay for a dinner that has moved.
async function startPayment(sql, env, url, id, tokenHash, shown, again = false) {
  const [b] = await sql.query(
    `select b.*, b.hold_expires_at > now() as live, d.starts_at, d.venue, d.status as dinner_status, d.starts_at > now() as upcoming,
            (select count(*)::int from booking_guests g where g.booking_id = b.id) as guest_count
     from bookings b join dinners d on d.id = b.dinner_id where b.id = $1 and b.token_hash = $2`, [id, tokenHash]);
  if (!b) return err(404, "Booking not found");
  const mode = paymentMode(env);
  if (!mode) return err(503, "Payments aren’t open yet, so this booking can’t be completed.");
  // paid: money has been or may have been sent, so the page shows the payment's outcome instead of offering to pay again.
  if (b.status === "confirmed") return json({ error: "This booking is already confirmed.", paid: true }, 409);
  if (b.status !== "held" || !b.live) return err(410, "Your seat hold has ended, so a new payment can’t start. Hold the seats again to continue.");
  if (!b.booker_name || b.guest_count !== b.seats) return err(409, "Save the booker and guest details before paying.");
  const amount = b.seats * b.unit_price_fils;
  if (amount < 200) return err(400, "Ziina’s minimum payment is AED 2.");

  // Reuse the payment already in flight (e.g. the buyer cancelled on Ziina and came back) unless Ziina says it ended.
  let [open] = await sql.query(
    `select *, created_at < now() - make_interval(secs => $3) as stale from payments where booking_id = $1 and status = any($2)`,
    [id, OPEN, (ZIINA_TIMEOUT_MS + 5000) / 1000]);
  if (open && !open.ziina_id) {
    // Another Pay request is creating this payment right now (overlapping clicks or tabs). Wait for its answer and
    // share it rather than creating a second Ziina payment. Its Ziina call is bounded, so a create older than that
    // (the request died mid-call) is abandoned.
    // ponytail: an abandoned create may have made an intent at Ziina that nobody pays; it expires with the hold.
    for (let i = 0; !open.stale && open.status === "creating" && i < 36; i++) {
      await new Promise((r) => setTimeout(r, 500));
      [open] = await sql.query("select *, false as stale from payments where id = $1", [open.id]);
    }
    if (open.status === "creating" && !open.stale) return json({ error: "Your payment is still starting. Please try again in a moment.", retry: true }, 409);
    if (open.status === "creating") await sql.query("update payments set status = 'failed', updated_at = now() where id = $1 and status = 'creating'", [open.id]);
    if (!OPEN.includes(open.status) || open.status === "creating") open = null; // it failed: start a new one below
  }
  const now = open && ((await settle(sql, env, open)) ?? open.status);
  if (now === "pending") return json({ error: "Your payment is still processing. Please wait a moment.", paid: true }, 409);
  if (now === "completed") return json({ error: "This booking has already been paid.", paid: true }, 409);
  if (b.dinner_status !== "published" || !b.upcoming)
    return err(409, b.upcoming ? "This dinner is no longer open for booking, so the payment didn’t start. You haven’t been charged." : "This dinner has already started, so the payment didn’t start. You haven’t been charged.");
  const dinner = { startsAt: new Date(b.starts_at).toISOString(), venue: b.venue };
  if (shown?.startsAt && (shown.startsAt !== dinner.startsAt || shown.venue !== dinner.venue))
    return json({ error: "The host has just changed this dinner’s date, time or place. The new details are shown here and your seats are still held. Check them, then pay if they suit you.", dinner }, 409);
  const test = mode === "test";
  if (now === "requires_payment_instrument" || now === "requires_user_action") {
    if (open.test === test) return json({ redirectUrl: open.redirect_url });
    // Started before payments switched between test and real: never reuse it.
    await sql.query("update payments set status = 'canceled', updated_at = now() where id = $1 and resolution is null and status <> 'completed'", [open.id]);
  }

  const [pay] = await sql.query(
    "insert into payments (booking_id, amount_fils, test) values ($1, $2, $3) on conflict do nothing returning id", [id, amount, test]);
  // Another request started one between our look above and this insert: go back and share that one.
  if (!pay) return again ? json({ error: "Your payment is still starting. Please try again in a moment.", retry: true }, 409)
    : startPayment(sql, env, url, id, tokenHash, shown, true);

  const back = (result) => `${url.origin}/payment.html?booking=${id}&result=${result}`;
  const when = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Dubai", day: "numeric", month: "long" }).format(new Date(b.starts_at));
  const r = await ziina(env, "/payment_intent", {
    amount, currency_code: "AED", test,
    message: `A’abali Supper Club · ${b.seats} ${b.seats === 1 ? "seat" : "seats"} · ${when}`,
    success_url: back("success"), cancel_url: back("cancel"), failure_url: back("failure"),
    expiry: String(new Date(b.hold_expires_at).getTime()),
  }).catch((e) => (console.error(e), null));
  const intent = r?.ok ? await r.json().catch(() => null) : null;
  if (!intent?.id || !intent.redirect_url) {
    if (r) console.error("Ziina create failed", r.status, await r.text().catch(() => ""));
    await sql.query("update payments set status = 'failed', updated_at = now() where id = $1", [pay.id]);
    return err(502, "We couldn’t reach Ziina to start the payment. Please try again.");
  }
  await sql.query(
    "update payments set ziina_id = $2, status = $3, redirect_url = $4, updated_at = now() where id = $1",
    [pay.id, intent.id, ZIINA_STATUSES.has(intent.status) ? intent.status : "requires_payment_instrument", intent.redirect_url]);
  return json({ redirectUrl: intent.redirect_url });
}

// Reads the payment from Ziina and applies it. Safe to run any number of times, concurrently: the dinner row lock
// serialises settlements, a booking is confirmed only from 'held', and a payment is resolved only once.
// Returns the payment's status as Ziina reports it, or null if Ziina couldn't be read (nothing changed).
// Once real payments are on, a leftover test payment never confirms a booking.
async function settle(sql, env, p) {
  const r = await ziina(env, `/payment_intent/${encodeURIComponent(p.ziina_id)}`).catch((e) => (console.error(e), null));
  const i = r?.ok ? await r.json().catch(() => null) : null;
  if (!i || i.id !== p.ziina_id || !ZIINA_STATUSES.has(i.status)) return null;
  if (i.status !== "completed") {
    await sql.query(
      "update payments set status = $2, updated_at = now() where id = $1 and resolution is null and status <> 'completed'", [p.id, i.status]);
    return i.status;
  }
  const oldTest = p.test && paymentMode(env) === "live";
  const amountOk = i.amount === p.amount_fils && i.currency_code === "AED" && !oldTest;
  const mismatch = oldTest ? "Test payment, finished after real payments were switched on"
    : `Amount or currency did not match the booking: Ziina shows ${i.currency_code} ${(Number(i.amount) / 100).toFixed(2)}`;
  // A late payment (hold expired) confirms only if the whole group still fits; it never confirms a hold the buyer
  // released or a booking that is already confirmed. Anything else is flagged for refund resolution.
  const others = `(select coalesce(sum(o.seats), 0) from bookings o where o.dinner_id = d.id and o.id <> b.id
    and (o.status = 'confirmed' or (o.status = 'held' and o.hold_expires_at > now())))`;
  const [, , [resolved]] = await sql.transaction((tx) => [
    tx.query("select d.id from dinners d join bookings b on b.dinner_id = d.id where b.id = $1 for update of d", [p.booking_id]),
    tx.query(
      `update bookings b set status = 'confirmed', confirmed_payment_id = $2, confirmed_at = now(), updated_at = now()
       from dinners d
       where b.id = $1 and d.id = b.dinner_id and $3::boolean and b.status = 'held'
         and exists (select 1 from payments where id = $2 and resolution is null)
         and (b.hold_expires_at > now() or (d.starts_at > now() and d.capacity - ${others} >= b.seats))`,
      [p.booking_id, p.id, amountOk]),
    tx.query(
      `update payments set status = 'completed', updated_at = now(),
         resolution = case when b.confirmed_payment_id = $1 then 'confirmed' else 'refund_needed' end,
         note = case when b.confirmed_payment_id = $1 then null
                     when not $2::boolean then $3
                     when b.status = 'confirmed' then 'Booking was already paid by another payment'
                     when b.status = 'released' then 'Hold was released before payment'
                     else 'Seats were no longer available when the late payment arrived' end
       from bookings b where payments.id = $1 and b.id = payments.booking_id and payments.resolution is null
       returning payments.resolution`,
      [p.id, amountOk, mismatch]),
  ]);
  if (resolved?.resolution === "refund_needed") {
    await notifyOwed(sql, env, p.booking_id).catch((e) => console.error("Payment owed email", p.booking_id, e.message));
    return "completed";
  }
  // Ticket 03: the confirmation email follows verified settlement. Every settle() of a confirmed booking may call it;
  // deliver() sends it once, and the scheduled job retries an unresolved send. The email never holds up settlement.
  if (env.RESEND_API_KEY && env.SITE_URL)
    await sendConfirmation(sql, env, p.booking_id).catch((e) => console.error("Confirmation email", p.booking_id, e.message));
  return "completed";
}

async function paymentStatus(sql, env, id, tokenHash) {
  const read = () => sql.query(
    `select b.*, b.hold_expires_at > now() as live, extract(epoch from b.hold_expires_at - now())::int as seconds_left,
            d.starts_at, d.venue, p.id as pay_id, p.ziina_id, p.status as pay_status, p.amount_fils, p.resolution,
            ${REFUND_STATE} as refund_status, r.amount_fils as refund_fils, p.test
     from bookings b join dinners d on d.id = b.dinner_id
     left join lateral (select * from payments where booking_id = b.id order by ${MAIN_PAYMENT} limit 1) p on true
     left join refunds r on r.booking_id = b.id
     where b.id = $1 and b.token_hash = $2`, [id, tokenHash]);
  let [b] = await read(), unread = false;
  if (!b) return err(404, "Booking not found");
  if (b.ziina_id && !b.resolution && !["failed", "canceled"].includes(b.pay_status)) {
    unread = (await settle(sql, env, { id: b.pay_id, booking_id: id, ziina_id: b.ziina_id, status: b.pay_status, amount_fils: b.amount_fils, test: b.test })) === null;
    [b] = await read();
  }
  const outcome =
    b.status === "confirmed" ? "confirmed"
    // Paid, then cancelled through Manage Booking: say so, with the refund as recorded (Manage Booking has the latest).
    : b.status === "cancelled" ? "cancelled"
    : b.resolution === "refund_needed" ? "unconfirmed"
    // Ziina couldn't be asked: the guest may well have paid, so never say they weren't charged.
    : b.pay_status === "pending" || unread ? "pending"
    : b.status === "held" && b.live ? (["failed", "canceled"].includes(b.pay_status) ? "failed" : "unpaid")
    : "expired";
  // paymentOpen: Ziina's checkout hadn't ended when we looked. A guest it sent back as paid may simply be ahead of its status.
  return json({ outcome, paymentOpen: OPEN.slice(1).includes(b.pay_status), ...holdView(b), startsAt: new Date(b.starts_at).toISOString(), venue: b.venue,
    ...(outcome === "unconfirmed" ? { reference: bookingRef(b.id) } : {}),
    ...(["confirmed", "cancelled"].includes(outcome) ? { reference: bookingRef(b.id),
      cancelBy: new Date(new Date(b.starts_at).getTime() - CANCEL_DAYS * 864e5).toISOString() } : {}),
    ...(outcome === "cancelled" ? { cancelledAt: new Date(b.cancelled_at).toISOString(),
      refund: b.refund_status ? { status: b.refund_status, amountFils: b.refund_fils, test: b.test !== false } : null } : {}) });
}

async function ziinaWebhook(req, sql, env) {
  const raw = await req.text();
  // Required before any public webhook endpoint: without a configured secret every webhook is refused.
  if (!env.ZIINA_WEBHOOK_SECRET) return err(503, "Webhook not configured");
  {
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.ZIINA_WEBHOOK_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
    const sig = (req.headers.get("x-hmac-signature") ?? "").toLowerCase();
    const bytes = /^[0-9a-f]{64}$/.test(sig) ? Uint8Array.from(sig.match(/../g), (h) => parseInt(h, 16)) : new Uint8Array();
    if (!(await crypto.subtle.verify("HMAC", key, bytes, new TextEncoder().encode(raw)))) return err(401, "Bad signature");
  }
  let body = null;
  try { body = JSON.parse(raw); } catch { return err(400, "Invalid JSON"); }
  const intentId = body?.event === "payment_intent.status.updated" ? body.data?.id : null;
  if (typeof intentId === "string") {
    const [p] = await sql.query("select * from payments where ziina_id = $1", [intentId]);
    // Not read back: any answer but 200 makes Ziina send the event again.
    if (p && !p.resolution && (await settle(sql, env, p)) === null) return err(503, "Payment could not be checked yet");
  }
  return json({ received: true });
}

// Each run takes the payments checked longest ago and stamps them first, so ones Ziina can't answer for go to the back
// of the queue instead of blocking newer ones, and overlapping runs take different ones.
// ponytail: 5 a run, because Workers Free allows 50 subrequests (Neon, Ziina, Resend) per run and the emails need
// some too; raise it on a paid plan.
async function reconcile(sql, env) {
  await sql.query("update payments set status = 'failed', updated_at = now() where status = 'creating' and created_at < now() - interval '10 minutes'");
  const open = await sql.query(
    `update payments set updated_at = now() where id in (
       select id from payments where resolution is null and ziina_id is not null and status not in ('failed', 'canceled')
         and created_at > now() - interval '3 days' order by updated_at limit 5 for update skip locked) returning *`);
  for (const p of open) await settle(sql, env, p).catch((e) => console.error("Payment check", p.id, e.message));
}

// ---------- Confirmation email and Manage Booking (Ticket 07) ----------
// The private link is /manage#<booking id>.<HMAC-SHA256(MANAGE_LINK_SECRET, booking id)>. It is derived rather than
// stored, so a retried send carries the identical link and message under the same Resend idempotency key. It sits in
// the URL fragment, which browsers never send to a server or in a Referer header.
// One secret signs every link, so rotating it revokes them all at once; link_version revokes one booking's.
const bookingRef = (id) => `AB-${id.slice(0, 8).toUpperCase()}`; // visible reference for support; never grants access
const enc = (s) => new TextEncoder().encode(s);
function manageKey(env) {
  if ((env.MANAGE_LINK_SECRET ?? "").length < 32) throw new Error("MANAGE_LINK_SECRET is missing or shorter than 32 characters");
  return crypto.subtle.importKey("raw", enc(env.MANAGE_LINK_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}
// `purpose` separates the links signed with this secret: "manage" (Manage Booking) and "feedback" (Ticket 10 survey).
// `b` is the booking: { id, link_version }. Raising link_version (a corrected email address) ends its earlier links.
const linkText = (purpose, b) => enc(`${purpose}:${b.id}${b.link_version ? `:${b.link_version}` : ""}`);
async function manageToken(env, b, purpose = "manage") {
  return `${b.id}.${b64url(new Uint8Array(await crypto.subtle.sign("HMAC", await manageKey(env), linkText(purpose, b))))}`;
}
// Returns the booking id the token was issued for, or null. crypto.subtle.verify compares in constant time.
async function manageBookingId(sql, env, token, purpose = "manage") {
  const m = /^([0-9a-f-]{36})\.([A-Za-z0-9_-]{43})$/.exec(token ?? "");
  if (!m || !UUID.test(m[1])) return null;
  const sig = Uint8Array.from(atob(m[2].replace(/-/g, "+").replace(/_/g, "/") + "="), (c) => c.charCodeAt(0));
  const [b] = await sql.query("select id, link_version from bookings where id = $1", [m[1]]);
  return b && (await crypto.subtle.verify("HMAC", await manageKey(env), sig, linkText(purpose, b))) ? b.id : null;
}

const BOOKING_VIEW = `select b.id, b.link_version, b.seats, b.unit_price_fils, b.status, b.booker_name, b.booker_email, b.booker_phone,
    d.starts_at, d.venue, d.address, d.arrival_details, d.starts_at - b.confirmed_at <= interval '24 hours' as booked_late,
    coalesce((select json_agg(json_build_object('seat', g.seat_no, 'name', g.name, 'allergies', g.allergies, 'diet', g.diet, 'notes', g.notes)
              order by g.seat_no) from booking_guests g where g.booking_id = b.id), '[]') as guests
  from bookings b join dinners d on d.id = b.dinner_id`;

// GET /api/manage with the link's token in x-manage-token. An invalid token, a token for another booking and a
// booking that isn't confirmed all get the same 404, so the response never says whether a booking exists.
// Ticket 08: a cancelled booking still opens (read-only) so the buyer can follow the refund.
const INVALID_LINK = "This booking link isn’t valid.";
async function manageBooking(req, sql, env) {
  const id = await manageBookingId(sql, env, req.headers.get("x-manage-token"));
  const b = id && await manageView(sql, id);
  return b ? json(b) : err(404, INVALID_LINK);
}

// ---------- Guest cancellation and refunds (Ticket 08) ----------
// TEST POLICY, not the final one: the whole booking can be cancelled up to 7 days before dinner (inclusive) for a
// refund of the original charge. Later than that, the host can cancel it for the guest until dinner starts (hostCancel).
// Partial cancellations, transfers and the real refund amount are open decisions.
// The site never sends money back: a cancellation leaves a refund due, the host sends it in Ziina and marks it
// (markRefunded). Ziina's refund API refused test payments (22 Dec 2026); that code is in git history before this change.
// The simulated, provider_id, attempts and last_error columns of refunds are from then: the Worker doesn't read them.
const CANCEL_DAYS = 7;
const MANAGE_DAYS = 30; // after this many days past dinner, a Manage Booking link shows the dinner and refund only
const CANCEL_OPEN = `now() <= d.starts_at - make_interval(days => ${CANCEL_DAYS})`;

// What the Manage Booking page shows. For a confirmed booking it includes the cancellation preview: computing it
// changes nothing. Returns null for anything the link may not open.
async function manageView(sql, id) {
  const [b] = await sql.query(
    `${BOOKING_VIEW} left join payments p on p.id = b.confirmed_payment_id left join refunds r on r.booking_id = b.id
     where b.id = $1 and b.status in ('confirmed', 'cancelled')`.replace("select b.id,",
    `select ${CANCEL_OPEN} as can_cancel, d.starts_at - make_interval(days => ${CANCEL_DAYS}) as cancel_by, b.cancelled_at,
            d.starts_at < now() - make_interval(days => ${MANAGE_DAYS}) as closed,
            coalesce(p.amount_fils, b.seats * b.unit_price_fils) as charged_fils,
            ${REFUND_STATE} as refund_status, r.amount_fils as refund_fils, r.seats_released, p.test, b.id,`), [id]);
  if (!b) return null;
  return {
    reference: bookingRef(b.id), status: b.status, seats: b.seats, totalFils: b.charged_fils,
    startsAt: new Date(b.starts_at).toISOString(), venue: b.venue,
    ...(b.closed ? { closed: true } : { // an old or forwarded link no longer shows anyone's details
      ...(b.status === "confirmed" ? { address: b.address, arrivalDetails: b.arrival_details } : {}),
      booker: { name: b.booker_name, email: b.booker_email, phone: b.booker_phone }, guests: b.guests }),
    cancellation: b.status === "confirmed"
      ? { eligible: b.can_cancel, cancelBy: new Date(b.cancel_by).toISOString(), seats: b.seats, refundFils: b.charged_fils, testPolicy: b.test !== false }
      : { cancelledAt: new Date(b.cancelled_at).toISOString(), seatsReleased: b.seats_released,
          refund: { status: b.refund_status, amountFils: b.refund_fils, test: b.test !== false } },
  };
}

// Cancels a confirmed booking for the guest ('buyer') or the host. One statement checks the deadline against the server
// clock, cancels the booking (which releases its seats at once) and creates the one refund. A repeated or concurrent
// submission finds it already cancelled and changes nothing. Returns whether this call did the cancelling.
async function cancelOnce(sql, env, ctx, id, by, dinnerId = null) {
  const [created] = await sql.query(
    `with c as (
       update bookings b set status = 'cancelled', cancelled_at = now(), cancelled_by = $2, updated_at = now()
       from dinners d where b.id = $1 and d.id = b.dinner_id and b.status = 'confirmed' and ($3::uuid is null or d.id = $3)
         and ${by === "host" ? "d.starts_at > now()" : CANCEL_OPEN}
       returning b.id, b.seats, b.unit_price_fils, b.confirmed_payment_id)
     insert into refunds (booking_id, payment_id, amount_fils, seats_released, simulated)
     select c.id, c.confirmed_payment_id, coalesce(p.amount_fils, c.seats * c.unit_price_fils), c.seats, false
     from c left join payments p on p.id = c.confirmed_payment_id returning id`, [id, by, dinnerId]);
  // The host email never holds up or changes the answer: it is sent after the response, and the scheduled job
  // retries it (sendDueHostCancellations), not a repeat submission.
  if (created) ctx.waitUntil(notifyHostOfCancellation(sql, env, id).catch((e) => console.error("Host email", id, e.message)));
  return !!created;
}

// POST /api/manage/cancel, from the guest's private link.
async function cancelBooking(req, sql, env, url, ctx) {
  if (!sameOrigin(req, url)) return err(403, "Cross-site request refused");
  const id = await manageBookingId(sql, env, req.headers.get("x-manage-token"));
  if (!id) return err(404, INVALID_LINK);
  const justCancelled = await cancelOnce(sql, env, ctx, id, "buyer");
  const view = await manageView(sql, id);
  if (!view) return err(404, INVALID_LINK);
  if (view.status === "confirmed")
    return json({ error: "Cancellation closed 7 days before dinner, so this booking can’t be cancelled here. Please contact A’abali.", ...view }, 409);
  return json({ ...view, justCancelled });
}

// Host: cancel a booking for a guest, without the 7-day limit, until dinner starts. After that the seats can't be resold
// and the evening's records (no-show, feedback) apply, so it is refused. A repeat changes nothing.
async function hostCancel(sql, env, ctx, dinnerId, id) {
  if (!(await cancelOnce(sql, env, ctx, id, "host", dinnerId))) {
    const [b] = await sql.query(
      "select b.status, d.starts_at <= now() as started from bookings b join dinners d on d.id = b.dinner_id where b.id = $1 and d.id = $2", [id, dinnerId]);
    if (!b) return err(404, "Booking not found");
    if (b.status === "confirmed" && b.started) return err(409, "This dinner has already started, so the booking can’t be cancelled.");
    if (b.status !== "cancelled") return err(409, "Only a confirmed booking can be cancelled.");
  }
  return dinnerBookings(sql, dinnerId);
}

// Host: "I have sent this refund in Ziina." Records when (completed_at) and by whom (marked_by), then emails the guest.
// A repeat finds it completed: no change, no second email.
async function markRefunded(sql, env, ctx, dinnerId, id, user) {
  const [marked] = await sql.query(
    `update refunds r set status = 'completed', completed_at = now(), marked_by = $3, updated_at = now()
     from bookings b where b.id = r.booking_id and b.id = $1 and b.dinner_id = $2 and b.status = 'cancelled' and r.status <> 'completed'
     returning r.id`, [id, dinnerId, user.email || user.id]);
  if (marked) ctx.waitUntil(sendRefundEmail(sql, env, id).catch((e) => console.error("Refund email", id, e.message)));
  else {
    const [r] = await sql.query("select 1 from refunds r join bookings b on b.id = r.booking_id where b.id = $1 and b.dinner_id = $2", [id, dinnerId]);
    if (!r) return err(404, "No refund was found for this booking");
  }
  return dinnerBookings(sql, dinnerId);
}

// Host: "I have sent back this late or extra payment in Ziina." The dashboard names the payments it showed her, so one
// that arrived since stays owed, and a repeat changes nothing. The guest isn't emailed: refund_sent is one per booking
// and belongs to its cancellation refund.
async function markExtraRefunded(sql, dinnerId, id, body, user) {
  const ids = body?.payments;
  if (!Array.isArray(ids) || !ids.length || ids.length > 50 || !ids.every((x) => typeof x === "string" && UUID.test(x))) return err(400, "Send { payments: [ids] }");
  const [{ n }] = await sql.query(
    `with named as (
       select p.id from payments p join bookings b on b.id = p.booking_id
       where p.id = any($3::uuid[]) and b.id = $1 and b.dinner_id = $2 and p.resolution = 'refund_needed'),
     marked as (
       update payments set refunded_at = now(), refunded_by = $4, updated_at = now()
       where id in (select id from named) and ${OWED} returning id)
     select count(*)::int as n from named`, [id, dinnerId, ids, user.email || user.id]);
  return n ? dinnerBookings(sql, dinnerId) : err(404, "No refund was found for this booking");
}
// Host: correct the booker's or guests' details on a confirmed booking (a name, an allergy, a mistyped email). Same rules
// as checkout. A new email address gets the confirmation, with the private link, straight away.
async function editBooking(sql, env, dinnerId, id, body) {
  if (!UUID.test(dinnerId) || !UUID.test(id)) return err(404, "Booking not found");
  const [b] = await sql.query("select seats, status, booker_email, details_cleared_at from bookings where id = $1 and dinner_id = $2", [id, dinnerId]);
  if (!b) return err(404, "Booking not found");
  if (b.status !== "confirmed") return err(409, "Only a confirmed booking’s details can be changed.");
  if (b.details_cleared_at) return err(409, "This booking’s guest details have been deleted, so they can’t be changed.");
  const v = validateDetails(body, b.seats);
  if (v.error) return err(400, v.error);
  const updated = await writeDetails(sql, v, "dinner_id = $2 and status = 'confirmed' and details_cleared_at is null", [id, dinnerId]);
  if (!updated.length) return err(409, "This booking has just changed, so nothing was saved. Refresh and try again.");
  if (v.booker.email === b.booker_email) return json({ saved: true });
  await sql.query("update bookings set link_version = link_version + 1 where id = $1", [id]); // the old address's links end here
  return json({ saved: true, email: await sendAgain(sql, env, id, "kind in ('confirmation', 'reminder') or status <> 'sent'") });
}

// Host: send the confirmation again (the guest lost it, or it failed).
async function resendConfirmation(sql, env, dinnerId, id) {
  if (!UUID.test(dinnerId) || !UUID.test(id)) return err(404, "Booking not found");
  const [b] = await sql.query("select status from bookings where id = $1 and dinner_id = $2", [id, dinnerId]);
  if (b?.status !== "confirmed") return err(409, "Only a confirmed booking has a confirmation email.");
  const email = await sendAgain(sql, env, id, "kind = 'confirmation'");
  return email === "sent" ? json({ email }) : err(502, email === "ineligible" ? "This booking has no Ziina payment, so it has no confirmation email."
    : email === "not configured" ? "Emails aren’t set up on this site." : "The email couldn’t be sent just now. The site will try again by itself.");
}

// Reopens this booking's delivery records that match `which` as new messages (generation gives Resend a new key), then
// sends the confirmation. The scheduled job sends the others when they are due.
async function sendAgain(sql, env, id, which) {
  if (!env.RESEND_API_KEY || !env.SITE_URL) return "not configured";
  await sql.query(
    `update email_deliveries set status = 'failed', attempts = 0, generation = generation + 1, request_body = null, retrying_uncertain = false,
       last_error = null, sent_at = null, arrival_included = null, created_at = now(), updated_at = now() - interval '3 minutes'
     where booking_id = $1 and (${which})`, [id]);
  return sendConfirmation(sql, env, id).catch((e) => (console.error("Confirmation email", id, e.message), "failed"));
}

// A late or extra payment the host still has to send back.
const OWED = "resolution = 'refund_needed' and refunded_at is null";

// A refund row (alias r) is due until the host marks it as refunded; null when there is no row. ('failed' is an old
// automatic refund Ziina refused: still the host's to send.)
const REFUND_STATE = "case when r.status <> 'completed' then 'due' else r.status end";

// Host email for a cancellation, when a sender and HOST_NOTIFY_EMAIL are configured. One per booking (deliver()).
async function notifyHostOfCancellation(sql, env, id) {
  if (!env.RESEND_API_KEY || !env.HOST_NOTIFY_EMAIL) return "not configured";
  const [b] = await sql.query(
    `select b.id, b.booker_name, b.cancelled_by, d.starts_at, r.seats_released, r.amount_fils, p.test, ${REFUND_STATE} as refund
     from bookings b join dinners d on d.id = b.dinner_id join refunds r on r.booking_id = b.id left join payments p on p.id = r.payment_id where b.id = $1 and b.status = 'cancelled'`, [id]);
  if (!b) return "ineligible";
  const ref = bookingRef(b.id), seats = `${b.seats_released} ${b.seats_released === 1 ? "seat" : "seats"}`;
  const dinner = `${dubaiTime(b.starts_at, { weekday: "short", day: "numeric", month: "short", year: "numeric" })}, ${dubaiTime(b.starts_at, { hour: "numeric", minute: "2-digit", hour12: true })}`;
  const amount = `${aedText(b.amount_fils)}${b.test ? " (test payment, no money moves)" : ""}`;
  const due = b.refund === "due"; // not if she marked it before a retry of this email
  const lines = [b.cancelled_by === "host" ? `Booking ${ref} for ${b.booker_name || "a guest"} was cancelled in the host dashboard.`
      : `${b.booker_name || "A guest"} cancelled booking ${ref} through Manage Booking.`, "",
    `Dinner: ${dinner} (Dubai time)`, `Seats released to sale: ${seats}`,
    due ? `Refund due: ${amount}. ${b.test ? "Press" : "Send it in Ziina, then press"} Mark as refunded in the host dashboard.` : `Refund: ${amount}, already sent.`, "",
    hostDesk(env)];
  return deliver(sql, env, b.id, "host_cancellation", hostEmail(env, `Cancellation · ${ref} · ${due ? `${aedText(b.amount_fils)} refund due` : `${seats} released`}`, lines));
}
const hostDesk = (env) => `A’abali host dashboard${env.SITE_URL ? `: ${env.SITE_URL.replace(/\/$/, "")}/admin/` : ""}`;
const hostEmail = (env, subject, lines) => JSON.stringify({ from: EMAIL_FROM(env), to: [env.HOST_NOTIFY_EMAIL], subject, text: lines.join("\n"),
  html: `<div style="font:16px/1.5 Arial,sans-serif">${lines.map((l) => l ? `<p style="margin:0 0 6px">${escHtml(l)}</p>` : "").join("")}</div>` });

// A payment arrived that has to go back (no booking, or a second payment): tell the host, and the guest, who was charged
// and may have closed the page. One of each per booking (deliver()): a further payment shows in the dashboard only.
async function notifyOwed(sql, env, id) {
  if (!env.RESEND_API_KEY) return;
  const [b] = await sql.query(
    `select b.id, b.status, b.booker_name, b.booker_email, b.booker_phone, d.starts_at, x.*
     from bookings b join dinners d on d.id = b.dinner_id
     join lateral (select count(*)::int as n, coalesce(sum(amount_fils), 0)::int as fils, bool_and(test) as test,
                          (array_agg(note order by created_at desc))[1] as note from payments where booking_id = b.id and ${OWED}) x on x.n > 0
     where b.id = $1`, [id]);
  if (!b) return;
  const ref = bookingRef(b.id), extra = ["confirmed", "cancelled"].includes(b.status), amount = aedText(b.fils);
  const dinner = `${dubaiLong(b.starts_at)} (Dubai time)`, test = b.test ? " (test payment, no money moves)" : "";
  if (env.HOST_NOTIFY_EMAIL) {
    const lines = [extra ? `${b.booker_name || "A guest"} paid again for booking ${ref}, which was already paid.` : `${b.booker_name || "A guest"} paid for booking ${ref}, but the booking couldn’t be confirmed.`, "",
      ...(b.note ? [`Reason: ${b.note}`] : []), `Dinner: ${dinner}`, `Guest: ${[b.booker_name, b.booker_email, b.booker_phone].filter(Boolean).join(" · ") || "no details"}`,
      `Refund due: ${amount}${test}. ${b.test ? "Press" : "Check the payment in Ziina and send it back, then press"} Mark as refunded in the host dashboard.`, "", hostDesk(env)];
    await deliver(sql, env, b.id, "payment_owed_host", hostEmail(env, `Refund due · ${ref} · ${extra ? "paid twice" : "paid, but not booked"}`, lines));
  }
  if (b.booker_email) await deliver(sql, env, b.id, "payment_owed_guest", JSON.stringify({ from: EMAIL_FROM(env), to: [b.booker_email], ...owedEmail(b) }));
}
export function owedEmail(b) {
  const ref = bookingRef(b.id), first = (b.booker_name ?? "").trim().split(/\s+/)[0] || "there", extra = ["confirmed", "cancelled"].includes(b.status);
  const intro = extra ? `we received another payment for a booking you had already paid for. A’abali will send the extra payment back.${b.status === "confirmed" ? " Your booking is still confirmed." : ""}`
    : "we received your payment, but it arrived too late or didn’t match your booking, so you don’t have seats at this dinner. A’abali will send your money back.";
  const note = `${b.test ? "This is a test payment, so no money moves. " : ""}You don’t need to do anything. The host sends refunds by hand, and your bank may then take 5–7 business days to show it.`;
  const rows = [["Booking reference", ref], ["Dinner", `${dubaiLong(b.starts_at)} (Dubai time)`], ["Payment to refund", aedText(b.fils)]];
  return { subject: `${b.test ? "Test: " : ""}${extra ? "We’ll refund your extra payment" : "Your A’abali booking wasn’t confirmed"} · ${ref}`,
    text: [`Hi ${first},`, "", intro[0].toUpperCase() + intro.slice(1), "", ...rows.map(([k, v]) => `${k}: ${v}`), "", note, "", "A’abali Supper Club · Dubai"].join("\n"),
    html: emailHtml({ heading: extra ? "You paid twice" : "Your booking wasn’t confirmed", intro: `Hi ${first}, ${intro}`, rows, note, ref }) };
}
async function sendDueOwedEmails(sql, env) {
  if (!env.RESEND_API_KEY) return;
  const scope = env.REFUND_TEST_SCOPE || env.REMINDER_TEST_SCOPE || null;
  await closeStaleDeliveries(sql, ["payment_owed_host", "payment_owed_guest"], scope);
  const due = await sql.query(
    `select distinct b.id from bookings b cross join (values ('payment_owed_host'), ('payment_owed_guest')) k(kind)
     left join email_deliveries e on e.booking_id = b.id and e.kind = k.kind
     where exists (select 1 from payments p where p.booking_id = b.id and p.${OWED} and p.updated_at > now() - interval '3 days')
       and case k.kind when 'payment_owed_host' then $2::boolean else b.booker_email is not null end
       and ($1::text is null or b.token_hash = $1) and ${RETRY_DUE} limit 5`, [scope, !!env.HOST_NOTIFY_EMAIL]);
  for (const { id } of due) await notifyOwed(sql, env, id).catch((e) => console.error("Payment owed email", id, e.message));
}

// Scheduled retries for host cancellation emails, under the same rules as confirmations: deliver() reuses the stored
// request while the provider's answer is uncertain (same key, same bytes), at least 2 minutes apart, for up to 23 hours
// (the job runs every 30 minutes; MAX_TRIES only stops a runaway). When retries end (past Resend's 24-hour idempotency window, or no stored request to repeat) the
// record is closed as failed and the stored request cleared. REFUND_TEST_SCOPE (checks only) limits this to one
// check's bookings.
// Shared by the scheduled email jobs (deliver() applies the same rules when it claims a record). `e` is the
// email_deliveries row for the booking and kind, left-joined: no row yet, or not sent and eligible for a retry.
const MAX_TRIES = 60;
const RETRY_DUE = `(e.booking_id is null or (e.status <> 'sent' and e.attempts < ${MAX_TRIES}
  and e.updated_at < now() - interval '2 minutes' and e.created_at > now() - interval '23 hours'))`;
// Ends retries that can no longer be made safely: an uncertain send past Resend's 24-hour idempotency window, or one
// with no stored request to repeat. Closes the record as failed and clears the stored request.
function closeStaleDeliveries(sql, kind, scope) {
  return sql.query(
    `update email_deliveries e set status = 'failed', request_body = null, retrying_uncertain = false, attempts = ${MAX_TRIES},
       last_error = 'Delivery could not be confirmed. Review in Resend.', updated_at = now()
     from bookings b where b.id = e.booking_id and e.kind = any($1) and e.status = 'sending'
       and ($2::text is null or b.token_hash = $2)
       and (e.created_at <= now() - interval '23 hours' or e.request_body is null)`, [[kind].flat(), scope]);
}

async function sendDueHostCancellations(sql, env) {
  if (!env.RESEND_API_KEY || !env.HOST_NOTIFY_EMAIL) return;
  const scope = env.REFUND_TEST_SCOPE || null;
  await closeStaleDeliveries(sql, "host_cancellation", scope);
  const due = await sql.query(
    `select b.id from bookings b join refunds r on r.booking_id = b.id
     left join email_deliveries e on e.booking_id = b.id and e.kind = 'host_cancellation'
     where b.status = 'cancelled' and b.cancelled_at > now() - interval '3 days' and ($1::text is null or b.token_hash = $1)
       and ${RETRY_DUE}
     order by b.cancelled_at limit 20`, [scope]);
  for (const { id } of due) await notifyHostOfCancellation(sql, env, id).catch((e) => console.error("Host email", id, e.message));
}

// Tells the guest their refund was sent, once the host marks it. One per booking (deliver()); the scheduled job retries it.
async function sendRefundEmail(sql, env, id) {
  if (!env.RESEND_API_KEY || !env.SITE_URL) return "not configured";
  const [b] = await sql.query(
    `${BOOKING_VIEW.replace("select b.id,", "select r.amount_fils as refund_fils, p.test, b.id,")} join refunds r on r.booking_id = b.id left join payments p on p.id = r.payment_id
     where b.id = $1 and b.status = 'cancelled' and r.status = 'completed' and b.booker_email is not null`, [id]);
  if (!b) return "ineligible";
  const message = refundEmail(b, `${env.SITE_URL.replace(/\/$/, "")}/manage#${await manageToken(env, b)}`);
  return deliver(sql, env, b.id, "refund_sent", JSON.stringify({ from: EMAIL_FROM(env), to: [b.booker_email], ...message }));
}
export function refundEmail(b, link) {
  const ref = bookingRef(b.id), first = (b.booker_name ?? "").trim().split(/\s+/)[0] || "there";
  const rows = [["Booking reference", ref], ["Dinner", `${dubaiLong(b.starts_at)} (Dubai time)`], ["Refund", aedText(b.refund_fils)]];
  const sent = b.test ? "Your refund has been marked as sent. This was a practice booking, so no money moves."
    : "Your refund has been sent. Your bank may take 5–7 business days to show it.", note = "This is for your cancelled booking.";
  const text = [`Hi ${first},`, "", sent, "", ...rows.map(([k, v]) => `${k}: ${v}`), "", note, "",
    `View your booking: ${link}`, "This link is private to your booking. Please don’t forward it.", "", "A’abali Supper Club · Dubai"].join("\n");
  return { subject: `${b.test ? "Practice booking: your" : "Your"} A’abali refund has been sent · ${ref}`, text,
    html: emailHtml({ heading: b.test ? "Your practice refund" : "Your refund has been sent", intro: `Hi ${first}, y${sent.slice(1)}`, rows, note, link, ref, button: "View your booking" }) };
}
async function sendDueRefundEmails(sql, env) {
  if (!env.RESEND_API_KEY || !env.SITE_URL) return;
  const scope = env.REFUND_TEST_SCOPE || env.REMINDER_TEST_SCOPE || null;
  await closeStaleDeliveries(sql, "refund_sent", scope);
  const due = await sql.query(
    `select b.id from bookings b join refunds r on r.booking_id = b.id
     left join email_deliveries e on e.booking_id = b.id and e.kind = 'refund_sent'
     where b.status = 'cancelled' and r.status = 'completed' and r.completed_at > now() - interval '3 days'
       and b.booker_email is not null and ($1::text is null or b.token_hash = $1) and ${RETRY_DUE}
     order by r.completed_at limit 20`, [scope]);
  for (const { id } of due) await sendRefundEmail(sql, env, id).catch((e) => console.error("Refund email", id, e.message));
}

// ---------- 24-hour reminder (Ticket 09) ----------
// One reminder per booking, due from 24 hours before dinner until it starts, sent by the scheduled job (every 30
// minutes, so it goes out between 24 and 23.5 hours before). Only confirmed bookings paid by a verified payment, and
// not those whose sent confirmation already carried the arrival details (email_deliveries.arrival_included, recorded
// when it was sent; a booking made inside 24 hours). The fact is stored, not recalculated from the dinner's current
// time, so a dinner moved closer still reminds guests whose confirmation said details would follow. No record, an
// unresolved or failed confirmation, or an older record without the fact: the reminder goes out. Cancelled and unconfirmed bookings are skipped. A dinner with no
// exact address holds its reminders (the host sees it under Needs attention) until the address is added, while the dinner is
// still ahead. REMINDER_TEST_SCOPE (checks only) limits the job to one check's bookings.
const REMINDER_DUE = `b.status = 'confirmed' and p.ziina_id is not null and b.booker_email is not null
  and d.starts_at > now() and d.starts_at <= now() + interval '24 hours'
  and not exists (select 1 from email_deliveries ce where ce.booking_id = b.id and ce.kind = 'confirmation'
                  and ce.status = 'sent' and ce.arrival_included)`;

export function reminderEmail(b, link) {
  const ref = bookingRef(b.id);
  const when = `${dubaiLong(b.starts_at)} (Dubai time)`;
  const first = (b.booker_name ?? "").trim().split(/\s+/)[0] || "there";
  const rows = [["Booking reference", ref], ["Dinner", when], ["Venue", b.venue], ["Address", b.address],
    ["Seats", `${b.seats} ${b.seats === 1 ? "seat" : "seats"}`], ["Guests", b.guests.map((g) => g.name).join(", ")]];
  const note = b.arrival_details ? `Arrival and parking: ${b.arrival_details}` : "We look forward to seeing you.";
  const text = [`Hi ${first},`, "", "Your A’abali dinner is coming up. Here is everything you need to arrive.", "",
    ...rows.map(([k, v]) => `${k}: ${v}`), "", note, "",
    `Manage your booking: ${link}`, "This link is private to your booking. Please don’t forward it.", "",
    "A’abali Supper Club · Dubai"].join("\n");
  const html = emailHtml({ heading: "See you at A’abali", intro: `Hi ${first}, your dinner is coming up. Here is everything you need to arrive.`,
    rows, note, link, ref });
  return { subject: `Your A’abali dinner · ${dubaiLong(b.starts_at)} · ${ref}`, text, html };
}

// Re-reads the booking and dinner just before sending, so a cancellation or a dinner edit since the job picked the
// booking is respected. Retries reuse the stored request (deliver()).
export async function sendReminder(sql, env, bookingId, scope = null) {
  if (!env.RESEND_API_KEY || !env.SITE_URL) throw new Error("RESEND_API_KEY and SITE_URL are required to send email");
  const [b] = await sql.query(
    `${BOOKING_VIEW} join payments p on p.id = b.confirmed_payment_id
     where b.id = $1 and ${REMINDER_DUE} and ($2::text is null or b.token_hash = $2)`, [bookingId, scope]);
  if (!b) return "ineligible";
  if (!b.address.trim()) return "held"; // no address yet: nothing is claimed, so the next run looks again
  const message = reminderEmail(b, `${env.SITE_URL.replace(/\/$/, "")}/manage#${await manageToken(env, b)}`);
  return deliver(sql, env, b.id, "reminder", JSON.stringify({ from: EMAIL_FROM(env), to: [b.booker_email], ...message }));
}

async function sendDueReminders(sql, env) {
  if (!env.RESEND_API_KEY || !env.SITE_URL) return;
  const scope = env.REMINDER_TEST_SCOPE || null;
  await closeStaleDeliveries(sql, "reminder", scope);
  const due = await sql.query(
    `select b.id from bookings b join dinners d on d.id = b.dinner_id join payments p on p.id = b.confirmed_payment_id
     left join email_deliveries e on e.booking_id = b.id and e.kind = 'reminder'
     where ${REMINDER_DUE} and btrim(d.address) <> '' and ($1::text is null or b.token_hash = $1) and ${RETRY_DUE}
     order by d.starts_at limit 6`, [scope]);
  // 6 a run (here and in sendDueFeedback): each email takes 4 of the 50 subrequests Workers Free allows; the rest go next run.
  for (const { id } of due) await sendReminder(sql, env, id, scope).catch((e) => console.error("Reminder", id, e.message));
}

const dubaiTime = (d, opts) => new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Dubai", ...opts }).format(new Date(d));
const escHtml = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const aedText = (fils) => `AED ${(fils / 100).toLocaleString("en-US", { maximumFractionDigits: 2 })}`;

// Plain text and HTML from the same rows. Arrival details go in only for bookings made within 24 hours of dinner
// (spec); everyone else gets them in the reminder (Ticket 09). Whether they went in is recorded with the delivery.
export function confirmationEmail(b, link) {
  const ref = bookingRef(b.id);
  const when = dubaiLong(b.starts_at);
  const seats = `${b.seats} ${b.seats === 1 ? "seat" : "seats"}`;
  const first = (b.booker_name ?? "").trim().split(/\s+/)[0] || "there";
  const withArrival = confirmationHasArrival(b);
  const cancelBy = new Date(new Date(b.starts_at).getTime() - CANCEL_DAYS * 864e5);
  const rows = [["Booking reference", ref], ["Dinner", `${when} (Dubai time)`], ["Venue", b.venue],
    ...(withArrival ? [["Address", b.address]] : []), ["Seats", seats],
    ["Guests", b.guests.map((g) => g.name).join(", ")], ["Paid", aedText(b.seats * b.unit_price_fils)],
    ["Cancel for a refund", cancelBy > Date.now() ? `By ${dubaiLong(cancelBy)} (Dubai time), from Manage your booking. A’abali sends the refund and emails you when it’s done.`
      : `Closed: cancellation ends ${CANCEL_DAYS} days before dinner.`]];
  // The exact address and parking are on the private Manage Booking page from confirmation (Ticket 12 correction);
  // the 24-hour reminder repeats them. Bookings made inside 24 hours get them here too.
  const arrival = withArrival ? `${b.arrival_details || "We look forward to seeing you."}
Your private booking page has these details too.`
    : b.booked_late ? "We’ll email the exact address and arrival details before dinner. They’ll also appear on your private booking page."
    : b.address?.trim() ? "The exact address and parking details are on your private booking page now (button below). Your reminder the day before dinner repeats them."
    : "The exact address and parking details will appear on your private booking page once they’re confirmed. Your reminder the day before dinner repeats them.";
  const text = [`Hi ${first},`, "", "Your seats at A’abali Supper Club are confirmed.", "",
    ...rows.map(([k, v]) => `${k}: ${v}`), "", arrival.replace("(button below)", "(link below)"), "",
    `Manage your booking: ${link}`, "This link is private to your booking. Please don’t forward it.", "",
    "A’abali Supper Club · Dubai"].join("\n");
  const html = emailHtml({ heading: "Your booking is confirmed", intro: `Hi ${first}, your seats are confirmed. Here are the details.`,
    rows, note: arrival, link, ref });
  return { subject: `Your A’abali booking is confirmed · ${ref}`, text, html };
}

// Arrival details count as sent only with the exact address; without it the reminder still goes out once it's added.
export const confirmationHasArrival = (b) => Boolean(b.booked_late && b.address?.trim());

// The guest email layout (confirmation, reminder). `note` is plain text; line breaks are kept.
function emailHtml({ heading, intro, rows, note, link = null, ref, button = "Manage your booking", second = null }) {
  const td = "padding:10px 0;border-bottom:1px solid #d9cfbe;vertical-align:top";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head><body style="margin:0;background:#f5efe5;color:#1a1613;font:16px/1.5 Nunito,Arial,sans-serif">
<div style="max-width:520px;margin:0 auto;padding:32px 20px">
<p style="margin:0 0 4px;font-size:13px;letter-spacing:.08em;text-transform:uppercase;color:#5c544b">A’abali Supper Club</p>
<h1 style="margin:0 0 16px;font-size:26px;line-height:1.2">${escHtml(heading)}</h1>
<p style="margin:0 0 20px">${escHtml(intro)}</p>
<table role="presentation" style="width:100%;border-collapse:collapse;border-top:1px solid #1a1613">
${rows.map(([k, v]) => `<tr><td style="${td};color:#5c544b;width:42%">${k}</td><td style="${td};font-weight:700">${escHtml(v)}</td></tr>`).join("\n")}
</table>
<p style="margin:20px 0">${escHtml(note).replace(/\n/g, "<br>")}</p>
${!link ? `<p style="margin:0 0 28px;font-size:14px;color:#5c544b">Quote ${ref} if you contact us.</p>` : `<p style="margin:28px 0 8px"><a href="${escHtml(link)}" style="display:inline-block;background:#e1251b;color:#fff;text-decoration:none;font-weight:700;padding:14px 28px;border-radius:3px">${escHtml(button)}</a></p>
<p style="margin:0 0 28px;font-size:14px;color:#5c544b">This link is private to your booking. Please don’t forward it. Quote ${ref} if you contact us.</p>`}
${second ? `<p style="margin:0 0 8px"><a href="${escHtml(second.link)}" style="display:inline-block;border:1px solid #1a1613;color:#1a1613;text-decoration:none;font-weight:700;padding:13px 27px;border-radius:3px">${escHtml(second.button)}</a></p>
<p style="margin:0 0 28px;font-size:14px;color:#5c544b">${escHtml(second.note)}</p>` : ""}
<p style="margin:0;font-size:13px;color:#5c544b">A’abali Supper Club · Dubai</p>
</div></body></html>`;
}

// "Saturday 12 December 2026 at 7:30 pm", Dubai time. Built from single fields: ICU versions disagree on the commas
// in a combined long date.
function dubaiLong(at) {
  const part = (o) => dubaiTime(at, o);
  return `${part({ weekday: "long" })} ${part({ day: "numeric" })} ${part({ month: "long" })} ${part({ year: "numeric" })} at ${part({ hour: "numeric", minute: "2-digit", hour12: true })}`;
}

// Claim the message before sending. Reuse its exact bytes while provider acceptance is uncertain.
// The payment settlement hook and production retry schedule belong to Ticket 03.
export async function sendConfirmation(sql, env, bookingId, scope = null) {
  if (!env.RESEND_API_KEY || !env.SITE_URL) throw new Error("RESEND_API_KEY and SITE_URL are required to send email");
  const [b] = await sql.query(
    `${BOOKING_VIEW} join payments p on p.id = b.confirmed_payment_id
     where b.id = $1 and b.status = 'confirmed' and p.ziina_id is not null
       and b.booker_email is not null and ($2::text is null or b.token_hash = $2)`, [bookingId, scope]);
  if (!b) return "ineligible";
  const message = confirmationEmail(b, `${env.SITE_URL.replace(/\/$/, "")}/manage#${await manageToken(env, b)}`);
  return deliver(sql, env, b.id, "confirmation", JSON.stringify({ from: EMAIL_FROM(env), to: [b.booker_email], ...message }),
    confirmationHasArrival(b));
}

const EMAIL_FROM = (env) => env.EMAIL_FROM || "A’abali Supper Club <onboarding@resend.dev>";

// One email of each kind per booking (email_deliveries), sent through Resend under the key "<kind>/<booking id>".
// Claim the message before sending. Reuse its exact bytes while provider acceptance is uncertain.
// `arrivalIncluded` (confirmations) describes requestBody and is kept or replaced together with the stored request.
async function deliver(sql, env, bookingId, kind, requestBody, arrivalIncluded = null) {
  const [claim] = await sql.query(
    `insert into email_deliveries (booking_id, kind, request_body, arrival_included) values ($1, $3, $2, $4)
     on conflict (booking_id, kind) do update set status = 'sending', attempts = email_deliveries.attempts + 1, updated_at = now(),
       arrival_included = case when email_deliveries.request_body is null then excluded.arrival_included else email_deliveries.arrival_included end,
       request_body = coalesce(email_deliveries.request_body, excluded.request_body),
       retrying_uncertain = email_deliveries.status = 'sending'
       where email_deliveries.status <> 'sent' and email_deliveries.attempts < ${MAX_TRIES}
         and (email_deliveries.status <> 'sending' or email_deliveries.request_body is not null)
         and email_deliveries.updated_at < now() - interval '2 minutes' and email_deliveries.created_at > now() - interval '23 hours'
     returning attempts, request_body, retrying_uncertain, generation`, [bookingId, requestBody, kind, arrivalIncluded]);
  if (!claim) return "skipped"; // already sent, or another attempt is in flight or too recent

  let r = null, body = null;
  try {
    r = await fetch(`${env.RESEND_API_URL || "https://api.resend.com"}/emails`, {
      method: "POST",
      signal: AbortSignal.timeout(15000),
      headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, "content-type": "application/json", "idempotency-key": `${kind}/${bookingId}${claim.generation ? `/${claim.generation}` : ""}` },
      body: claim.request_body,
    });
    body = await r.json().catch(() => null);
  } catch (e) {
    body = { message: e.message };
  }
  if (r?.ok && body?.id) {
    await sql.query(
      "update email_deliveries set status = 'sent', provider_id = $2, last_error = null, sent_at = now(), updated_at = now(), request_body = null, retrying_uncertain = false where booking_id = $1 and kind = $3 and status <> 'sent' and generation = $4",
      [bookingId, body.id, kind, claim.generation]);
    return "sent";
  }
  // A refusal of a retry does not establish whether the earlier request was accepted.
  const conflict = r?.status === 409 && body?.name === "invalid_idempotent_request";
  const refused = !claim.retrying_uncertain && r && r.status >= 400 && r.status < 500 && r.status !== 409 && r.status !== 429;
  const terminal = conflict || claim.attempts >= MAX_TRIES;
  const result = refused || terminal ? "failed" : "sending";
  console.error("Email not sent", kind, bookingId, r?.status ?? "no answer", body?.name ?? body?.message ?? "");
  await sql.query(
    `update email_deliveries set status = $2, last_error = $3, updated_at = now(),
       request_body = case when $2 = 'failed' then null else request_body end,
       retrying_uncertain = $2 = 'sending' and retrying_uncertain,
       attempts = case when $5 then ${MAX_TRIES} else attempts end
     where booking_id = $1 and kind = $6 and status <> 'sent' and attempts = $4 and generation = $7`,
    [bookingId, result, terminal && !refused ? "Delivery could not be confirmed. Review in Resend." :
      `${r?.status ?? "network"}: ${body?.name ?? "no response"}`, claim.attempts, terminal, kind, claim.generation]);
  return result === "failed" ? "failed" : "uncertain";
}

// With a scope (CONFIRMATION_TEST_SCOPE, checks only) it makes first sends for that check's bookings. Without one (the
// scheduled job) it retries confirmations settle() attempted and recovers a booking confirmed by a verified payment
// whose first send never created a record (the request stopped after settlement), once it is 2 minutes old so the
// settling request has had its turn. deliver()'s record keeps it to one email either way.
async function sendDueConfirmations(sql, env, scope, venue = null) {
  if (!env.RESEND_API_KEY || !env.SITE_URL) return;
  await sql.query(
    `update email_deliveries e set status = 'failed', request_body = null, retrying_uncertain = false, attempts = ${MAX_TRIES},
       last_error = 'Delivery could not be confirmed. Review in Resend.', updated_at = now()
     from bookings b where b.id = e.booking_id and ($1::text is null or b.token_hash = $1) and e.kind = 'confirmation' and e.status = 'sending'
       and ($2::text is null or b.dinner_id in (select id from dinners where venue = $2))
       and (e.created_at <= now() - interval '23 hours' or e.request_body is null)`, [scope, venue]);
  const due = await sql.query(
    `select b.id from bookings b join payments p on p.id = b.confirmed_payment_id join dinners d on d.id = b.dinner_id
     left join email_deliveries e on e.booking_id = b.id and e.kind = 'confirmation'
     where b.status = 'confirmed' and p.ziina_id is not null and ($1::text is null or b.token_hash = $1)
       and ($2::text is null or d.venue = $2)
       and p.resolution = 'confirmed'
       and ($1::text is not null or e.booking_id is not null or b.confirmed_at < now() - interval '2 minutes')
       and b.confirmed_at > now() - interval '3 days'
       and b.booker_email is not null
       and ${RETRY_DUE}
     order by b.confirmed_at limit 20`, [scope, venue]);
  for (const { id } of due) await sendConfirmation(sql, env, id, scope).catch((e) => console.error("Confirmation email", id, e.message));
}

// ---------- Post-dinner feedback (Ticket 10) ----------
// One survey email per confirmed, paid booking, to the original buyer, at 11 a.m. Dubai time the day after the dinner
// (the scheduled job runs every 30 minutes, so it goes out between 11:00 and 11:30). Skipped: cancelled bookings and
// whole-group no-shows (bookings.no_show_at, set by the host). Eligibility is checked again just before sending, and
// sending goes through deliver() (one record, key "feedback/<booking id>", safe retries). The send window closes 3 days
// after the due time. A missed run can catch up within that window, including for a recent dinner at rollout.
// The link is /feedback#<id>.<HMAC("feedback:" + id)>: the same secret as Manage Booking, a different purpose, so
// neither link opens the other page. It accepts one response per booking without sign-in.
// FEEDBACK_TEST_SCOPE (checks only, or REMINDER_TEST_SCOPE, which the other checks already set) limits the job to
// one check's bookings.
const FEEDBACK_DUE_AT = `((date_trunc('day', d.starts_at at time zone 'Asia/Dubai') + interval '1 day 11 hours') at time zone 'Asia/Dubai')`;
const FEEDBACK_OPEN = `b.status = 'confirmed' and b.no_show_at is null and b.booker_email is not null
  and p.ziina_id is not null and p.resolution = 'confirmed' and d.starts_at <= now()`;
const FEEDBACK_DUE = `${FEEDBACK_OPEN} and now() >= ${FEEDBACK_DUE_AT} and now() < ${FEEDBACK_DUE_AT} + interval '3 days'
  and not exists (select 1 from feedback f where f.booking_id = b.id)`;
const FEEDBACK_TEXT_MAX = 600;
const ALBUM_EMAIL_NOTE = "The photo album is optional and separate from the survey. You can share this photo link with your party: anyone with it can view the album, and your booking can add one photo. Each photo stays in the album for 30 days from the day it is uploaded.";

// albumLink (optional): the private photo album, a separate link that works whether or not the survey is answered.
export function feedbackEmail(b, link, albumLink = null) {
  const ref = bookingRef(b.id);
  const first = (b.booker_name ?? "").trim().split(/\s+/)[0] || "there";
  const rows = [["Booking reference", ref], ["Dinner", `${dubaiLong(b.starts_at)} (Dubai time)`]];
  const note = "It takes a minute: a rating from 1 to 5 and two optional questions. You choose whether we may quote you.";
  const text = [`Hi ${first},`, "", "Thank you for joining us at A’abali. We’d love to hear how the evening was.", "",
    ...rows.map(([k, v]) => `${k}: ${v}`), "", note, "",
    `Share your feedback: ${link}`, "This link is private to your booking. Please don’t forward it.", "",
    ...(albumLink ? [`View or upload photos: ${albumLink}`, ALBUM_EMAIL_NOTE, ""] : []),
    "A’abali Supper Club · Dubai"].join("\n");
  const html = emailHtml({ heading: "How was your evening?", intro: `Hi ${first}, thank you for joining us at A’abali. We’d love to hear how the evening was.`,
    rows, note, link, ref, button: "Share your feedback",
    second: albumLink && { link: albumLink, button: "View or upload photos", note: ALBUM_EMAIL_NOTE } });
  return { subject: `How was your A’abali dinner? · ${ref}`, text, html };
}

export async function sendFeedbackRequest(sql, env, bookingId, scope = null) {
  if (!env.RESEND_API_KEY || !env.SITE_URL) throw new Error("RESEND_API_KEY and SITE_URL are required to send email");
  const [b] = await sql.query(
    `${BOOKING_VIEW} join payments p on p.id = b.confirmed_payment_id
     where b.id = $1 and ${FEEDBACK_DUE} and ($2::text is null or b.token_hash = $2)`, [bookingId, scope]);
  if (!b) return "ineligible"; // cancelled, marked no-show, answered, or out of the window since it was picked
  const site = env.SITE_URL.replace(/\/$/, "");
  const message = feedbackEmail(b, `${site}/feedback#${await manageToken(env, b, "feedback")}`,
    albumOn(env) ? `${site}/album#${await manageToken(env, b, "album")}` : null);
  return deliver(sql, env, b.id, "feedback", JSON.stringify({ from: EMAIL_FROM(env), to: [b.booker_email], ...message }));
}

async function sendDueFeedback(sql, env) {
  if (!env.RESEND_API_KEY || !env.SITE_URL) return;
  const scope = env.FEEDBACK_TEST_SCOPE || env.REMINDER_TEST_SCOPE || null;
  await closeStaleDeliveries(sql, "feedback", scope);
  const due = await sql.query(
    `select b.id from bookings b join dinners d on d.id = b.dinner_id join payments p on p.id = b.confirmed_payment_id
     left join email_deliveries e on e.booking_id = b.id and e.kind = 'feedback'
     where ${FEEDBACK_DUE} and ($1::text is null or b.token_hash = $1) and ${RETRY_DUE}
     order by d.starts_at limit 6`, [scope]);
  for (const { id } of due) await sendFeedbackRequest(sql, env, id, scope).catch((e) => console.error("Feedback email", id, e.message));
}

// GET /api/feedback (x-feedback-token): what the survey page shows, and the response if one was sent.
// POST /api/feedback: one response per booking; a repeat (or a second tab) gets the stored one back unchanged.
export function validateFeedback(v) {
  const rating = v?.rating;
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) return { error: "Choose a rating from 1 to 5" };
  const text = (x) => (typeof x === "string" ? x.trim() : x == null ? "" : null);
  const stoodOut = text(v.stoodOut), improve = text(v.improve);
  if (stoodOut === null || improve === null) return { error: "Answers must be text" };
  if (stoodOut.length > FEEDBACK_TEXT_MAX || improve.length > FEEDBACK_TEXT_MAX) return { error: `Keep each answer to ${FEEDBACK_TEXT_MAX} characters or fewer` };
  if (v.quoteOk !== undefined && typeof v.quoteOk !== "boolean") return { error: "Quote permission must be yes or no" };
  return { rating, stoodOut, improve, quoteOk: v.quoteOk === true };
}
const FEEDBACK_LINK = "This feedback link isn’t valid.";
async function feedbackView(sql, id) {
  const [b] = await sql.query(
    `select b.id, b.booker_name, d.starts_at, f.rating, f.stood_out, f.improve, f.quote_ok, f.created_at as answered_at
     from bookings b join dinners d on d.id = b.dinner_id join payments p on p.id = b.confirmed_payment_id
     left join feedback f on f.booking_id = b.id
     where b.id = $1 and ${FEEDBACK_OPEN}`, [id]);
  if (!b) return null;
  return { reference: bookingRef(b.id), firstName: (b.booker_name ?? "").trim().split(/\s+/)[0] || null,
    startsAt: new Date(b.starts_at).toISOString(), maxLength: FEEDBACK_TEXT_MAX,
    response: b.rating == null ? null : { rating: b.rating, stoodOut: b.stood_out, improve: b.improve, quoteOk: b.quote_ok,
      at: new Date(b.answered_at).toISOString() } };
}
async function feedback(req, sql, env, url) {
  const id = await manageBookingId(sql, env, req.headers.get("x-feedback-token"), "feedback");
  if (req.method === "POST" && !sameOrigin(req, url)) return err(403, "Cross-site request refused");
  // A booking that was cancelled or marked a no-show, or whose dinner hasn't happened, opens nothing (same 404).
  if (!id || !(await feedbackView(sql, id))) return err(404, FEEDBACK_LINK);
  if (req.method === "GET") return json(await feedbackView(sql, id));
  const v = validateFeedback(await req.json().catch(() => null));
  if (v.error) return err(400, v.error);
  const [row] = await sql.query(
    `insert into feedback (booking_id, rating, stood_out, improve, quote_ok)
     select b.id, $2, $3, $4, $5 from bookings b join dinners d on d.id = b.dinner_id join payments p on p.id = b.confirmed_payment_id
     where b.id = $1 and ${FEEDBACK_OPEN}
     on conflict (booking_id) do nothing returning booking_id`, [id, v.rating, v.stoodOut, v.improve, v.quoteOk]);
  const view = await feedbackView(sql, id);
  return view ? json({ ...view, justSent: !!row }, row ? 201 : 200) : err(404, FEEDBACK_LINK);
}

// Host: mark or undo a whole-group no-show (nobody from the booking came). Only for a confirmed booking whose dinner
// has started. It changes feedback eligibility only: booking, payment, refund and seat counts stay as they are.
async function setNoShow(req, sql, dinnerId, bookingId) {
  const body = await req.json().catch(() => null);
  if (typeof body?.noShow !== "boolean") return err(400, "Send { noShow: true | false }");
  const [row] = await sql.query(
    `update bookings b set no_show_at = case when $3 then coalesce(b.no_show_at, now()) end
     from dinners d where b.id = $1 and b.dinner_id = $2 and d.id = b.dinner_id and b.status = 'confirmed' and d.starts_at <= now()
     returning b.id`, [bookingId, dinnerId, body.noShow]);
  if (!row) return err(409, "Only a confirmed booking can be marked as a no-show, once the dinner has started.");
  return dinnerBookings(sql, dinnerId);
}

// ---------- Host bookings and kitchen (Ticket 06) ----------
// A booking's payment outcome, reported apart from its booking state. Shared by the dinner's booking list and the
// reference lookup, so both say the same thing. Needs b.status, b.cancel_refund, b.refunds (late or extra payments owed),
// b.refunded (those sent back) and b.pay_status (latest payment).
const PAY = { requires_payment_instrument: "awaiting", requires_user_action: "awaiting", creating: "awaiting",
  pending: "processing", completed: "paid", failed: "failed", canceled: "cancelled" };
// A cancellation needs the host until she marks its refund. cancel_refund is REFUND_STATE.
const CANCEL_REFUND = { due: "refund_due", completed: "refunded" };
// paid_extra_refund: the booking is paid and confirmed; another payment for it must be refunded.
// A cancelled booking reads refunded only once nothing is owed.
const paymentOf = (b) => b.status === "cancelled" && b.cancel_refund && !(b.cancel_refund === "completed" && b.refunds) ? CANCEL_REFUND[b.cancel_refund]
  : b.refunds ? (b.status === "confirmed" ? "paid_extra_refund" : "refund_needed")
  : b.refunded && b.pay_status === "completed" && !["confirmed", "cancelled"].includes(b.status) ? "refunded" : PAY[b.pay_status] ?? "none";

// Bookings that matter to the host for one dinner: confirmed, live holds, and any booking holding a payment resolved
// as refund_needed (whatever its note says), which stays listed once it is sent back. A refund on a confirmed booking is an extra (duplicate) payment. Booking and payment states are reported separately; the kitchen view is
// built from the same guest rows on the client.
async function dinnerBookings(sql, id) {
  const [[d], rows] = await sql.transaction((tx) => [
    tx.query(
      `select d.capacity, (select coalesce(sum(seats), 0) from bookings where dinner_id = d.id and status = 'confirmed')::int as confirmed,
              (select coalesce(sum(seats), 0) from bookings where dinner_id = d.id and status = 'held' and hold_expires_at > now())::int as held,
              -- Ticket 09/12: reminders due but held because the dinner has no exact address.
              (select count(*)::int from bookings b join payments p on p.id = b.confirmed_payment_id
               where b.dinner_id = d.id and ${REMINDER_DUE} and btrim(d.address) = ''
                 and not exists (select 1 from email_deliveries e where e.booking_id = b.id and e.kind = 'reminder' and e.status = 'sent')) as reminders_on_hold
       from dinners d where d.id = $1`, [id]),
    tx.query(
      `select b.id, b.seats, b.status, b.hold_expires_at > now() as live, b.hold_expires_at, b.created_at,
              b.booker_name, b.booker_email, b.booker_phone, p.status as pay_status, p.test, x.refunds, x.refunds_fils, x.refund_note, x.refund_ids, x.refunds_test, x.refunded,
              b.cancelled_at, b.cancelled_by, ${REFUND_STATE} as cancel_refund, r.amount_fils as cancel_refund_fils,
              r.seats_released, r.completed_at as refunded_at,
              b.no_show_at, (select starts_at <= now() from dinners where id = b.dinner_id) as started,
              f.rating, f.stood_out, f.improve, f.quote_ok, f.created_at as feedback_at,
              (select status from email_deliveries where booking_id = b.id and kind = 'feedback') as feedback_email,
              (select status from email_deliveries where booking_id = b.id and kind = 'refund_sent') as refund_email,
              -- Emails the guest hasn't got: refused, or still unanswered after an hour.
              (select json_agg(kind) from email_deliveries where booking_id = b.id and kind in ('confirmation', 'reminder', 'payment_owed_guest')
                 and (status = 'failed' or (status = 'sending' and created_at < now() - interval '1 hour'))) as undelivered,
              b.details_cleared_at is not null as cleared,
              coalesce((select json_agg(json_build_object('seat', g.seat_no, 'name', g.name, 'allergies', g.allergies,
                                                          'diet', g.diet, 'notes', g.notes) order by g.seat_no)
                        from booking_guests g where g.booking_id = b.id), '[]') as guests
       from bookings b
       left join lateral (select status, test from payments where booking_id = b.id order by ${MAIN_PAYMENT} limit 1) p on true
       left join lateral (select count(*) filter (where ${OWED})::int as refunds, coalesce(sum(amount_fils) filter (where ${OWED}), 0)::int as refunds_fils,
                                 (array_agg(nullif(btrim(note), '') order by created_at desc) filter (where ${OWED}))[1] as refund_note,
                                 coalesce(json_agg(id) filter (where ${OWED}), '[]') as refund_ids, bool_and(test) filter (where ${OWED}) as refunds_test,
                                 count(refunded_at)::int as refunded
                          from payments where booking_id = b.id) x on true
       left join refunds r on r.booking_id = b.id
       left join feedback f on f.booking_id = b.id
       where b.dinner_id = $1
         and (b.status in ('confirmed', 'cancelled') or (b.status = 'held' and b.hold_expires_at > now()) or x.refunds > 0 or x.refunded > 0 or p.status = 'pending')
       order by b.created_at`, [id]),
  ], { isolationLevel: "RepeatableRead", readOnly: true });
  if (!d) return err(404, "Dinner not found");
  const lc = (t) => t[0].toLowerCase() + t.slice(1);
  // A cancelled booking can owe two refunds: its cancellation refund and an extra (duplicate) payment. Each stays in
  // Needs attention until it is settled, independently of the other.
  const extra = (b) => `${b.refunds === 1 ? "An extra payment was" : `${b.refunds} extra payments were`} received and ${b.refunds === 1 ? "needs" : "need"} a refund.`;
  const by = (b) => `Cancelled by the ${b.cancelled_by === "host" ? "host" : "guest"}`;
  const cancelledAttention = (b) => [
    b.cancel_refund === "completed" ? (b.refunds ? `${by(b)}; the cancellation refund is complete.` : null)
      : !b.cancel_refund ? `${by(b)}; ${b.seats} ${b.seats === 1 ? "seat" : "seats"} released. No refund record was found for this cancellation, so check in Ziina whether a refund is owed.`
      : `${by(b)}; ${b.seats_released} ${b.seats_released === 1 ? "seat" : "seats"} released. A refund of ${aedText(b.cancel_refund_fils)} is due. ${b.test ? "It’s a test booking, so there’s nothing to send in Ziina. Just mark it as refunded." : "Send it in Ziina, then mark it as refunded."}`,
    b.refunds ? extra(b) : null,
  ].filter(Boolean).join(" ") || null;
  // A guest without their confirmation (private link) or reminder (address), while it still matters.
  const missedEmail = (b) => {
    const missed = b.status === "confirmed" && !b.started ? ["confirmation", "reminder"].filter((k) => b.undelivered?.includes(k)) : [];
    return missed.length ? `The ${missed.join(" and ")} email hasn’t reached the guest. Check the email address with them${b.booker_phone ? ` on ${b.booker_phone}` : ""} and correct it here if it’s wrong, or send them the details yourself.` : null;
  };
  const attention = (b) => [owedAttention(b), b.refunds && b.undelivered?.includes("payment_owed_guest") ? "The email telling the guest about it failed, so please contact them." : null,
    missedEmail(b)].filter(Boolean).join(" ") || null;
  const owedAttention = (b) =>
    b.status === "cancelled" ? cancelledAttention(b)
    : !b.refunds ? null
    : b.status === "confirmed"
      ? `Booking confirmed. ${extra(b)}`
      : `Paid, but not confirmed${b.refund_note ? ` (${lc(b.refund_note)})` : ""}. ${b.refunds === 1 ? "A refund is" : `${b.refunds} refunds are`} needed.`;
  return json({
    capacity: d.capacity, confirmedSeats: d.confirmed, heldSeats: d.held, remindersOnHold: d.reminders_on_hold,
    bookings: rows.map((b) => ({
      id: b.id, reference: bookingRef(b.id), seats: b.seats, createdAt: new Date(b.created_at).toISOString(),
      holdExpiresAt: new Date(b.hold_expires_at).toISOString(),
      booking: b.status === "held" && !b.live ? "expired" : b.status, // held | confirmed | released | expired
      // paid_extra_refund: the booking is paid and confirmed; another payment for it must be refunded.
      payment: paymentOf(b),
      refundsNeeded: b.refunds, refundsNeededFils: b.refunds_fils, refundsNeededIds: b.refund_ids, refundsNeededTest: !!b.refunds_test,
      extraRefunded: b.refunded, // late or extra payments already sent back
      cancellation: b.status !== "cancelled" ? null : {
        by: b.cancelled_by, at: new Date(b.cancelled_at).toISOString(), seatsReleased: b.seats_released ?? b.seats,
        refund: b.cancel_refund ? { status: b.cancel_refund, amountFils: b.cancel_refund_fils,
          completedAt: b.refunded_at && new Date(b.refunded_at).toISOString(), email: b.refund_email } : null, // email: null | sending | sent | failed
      },
      test: !!b.test,
      attention: attention(b), // what the host must act on, or null
      missedEmail: !!missedEmail(b),
      canEdit: b.status === "confirmed" && !b.cleared, detailsDeleted: b.cleared,
      booker: { name: b.booker_name, email: b.booker_email, phone: b.booker_phone },
      guests: b.guests,
      // Ticket 10
      canCancel: b.status === "confirmed" && !b.started, // by the host, for the guest
      noShow: !!b.no_show_at, canMarkNoShow: b.status === "confirmed" && b.started,
      feedbackEmail: b.feedback_email, // null | sending | sent | failed
      feedback: b.rating == null ? null : { rating: b.rating, stoodOut: b.stood_out, improve: b.improve, quoteOk: b.quote_ok,
        at: new Date(b.feedback_at).toISOString() },
    })),
  });
}

// ---------- Automatic delete (owner decision, 24 Dec 2026) ----------
// Keeps guests' private details no longer than needed, and the free database small. In one transaction:
//   7 days after a hold ended without a payment: the booking goes. If a Ziina checkout was opened, its bare record stays (so
//     a payment that turns up can still be traced) but names, contact details and guests go.
//   90 days after the dinner: allergies, diets and notes go. Names, contact details and amounts stay as the booking record.
//   A day after a hold ended: the hashed network address goes.
// A booking with money received or in progress is never treated as unfinished. Guest photos have their own 30-day rule.
// checkout.html tells guests these periods: change both together.
export async function deleteOldDetails(sql, venue = null) {
  const inScope = "($1::text is null or b.dinner_id in (select id from dinners where venue = $1))";
  const paid = "exists (select 1 from payments p where p.booking_id = b.id and p.status in ('pending', 'completed'))";
  const unfinished = `b.status in ('held', 'released') and b.hold_expires_at < now() - interval '7 days' and not ${paid} and ${inScope}`;
  const noCheckout = "not exists (select 1 from payments p where p.booking_id = b.id and p.ziina_id is not null)";
  const [, gone, cleared, aged] = await sql.transaction((tx) => [
    tx.query(`delete from payments x using bookings b where b.id = x.booking_id and ${unfinished} and ${noCheckout}`, [venue]),
    tx.query(`delete from bookings b where ${unfinished} and ${noCheckout} returning b.id`, [venue]),
    tx.query(
      `with c as (update bookings b set booker_name = null, booker_email = null, booker_phone = null, client_key = null, details_cleared_at = now()
                  where ${unfinished} and b.details_cleared_at is null returning b.id), g as (delete from booking_guests where booking_id in (select id from c))
       select id from c`, [venue]),
    tx.query(
      `with c as (update bookings b set details_cleared_at = now() from dinners d
                  where d.id = b.dinner_id and d.starts_at < now() - interval '90 days' and b.details_cleared_at is null
                    and (b.status in ('confirmed', 'cancelled') or ${paid}) and ${inScope} returning b.id),
            g as (update booking_guests set allergies = '{}', diet = 'No restriction', notes = '' where booking_id in (select id from c))
       select id from c`, [venue]),
    tx.query(`update bookings b set client_key = null where b.client_key is not null and b.hold_expires_at < now() - interval '1 day' and ${inScope}`, [venue]),
  ]);
  return { deleted: gone.length, cleared: cleared.length, aged: aged.length };
}

// ---------- Menus and photo album (Ticket 05) ----------

// Menu rows and the confirmed flag are saved together in one transaction: the dinner's whole menu is replaced.
export function validateMenu(b) {
  if (!b || typeof b !== "object" || typeof b.confirmed !== "boolean" || !Array.isArray(b.items)) return { error: "Send { confirmed, items }" };
  if (b.items.length > 20) return { error: "A menu can have at most 20 dishes" };
  const items = [];
  for (const [i, it] of b.items.entries()) {
    const course = String(it?.course ?? "").trim(), name = String(it?.name ?? "").trim(), description = String(it?.description ?? "").trim();
    if (!name || name.length > 120) return { error: `Dish ${i + 1} needs a name (up to 120 characters)` };
    if (course.length > 40) return { error: `Dish ${i + 1}: the course label can be up to 40 characters` };
    if (description.length > 300) return { error: `Dish ${i + 1}: the description can be up to 300 characters` };
    items.push({ position: i + 1, course, name, description });
  }
  if (b.confirmed && !items.length) return { error: "Add at least one dish before marking the menu confirmed" };
  return { confirmed: b.confirmed, items };
}

// ---------- Dinner cash: expenses and balance (Ticket 11) ----------
// A dinner summary from Neon records, not a Ziina payout (Ziina fees and settlement timing are not recorded here).
// Captured sales: completed payments. Completed refunds: marked as refunded by the host. Balance: captured sales less
// completed refunds less expenses. Refunds due, and late or extra payments still owed back
// (OWED), are shown but not deducted. Live totals leave out test payments and their refunds;
// that activity is reported separately as test activity.
const EXPENSE_MAX_FILS = 100000000; // AED 1,000,000 per line

export function validateExpense(b) {
  const description = typeof b?.description === "string" ? b.description.trim() : "";
  if (!description || description.length > 120) return { error: "Add a description of up to 120 characters" };
  if (!/^\d{1,7}(\.\d{1,2})?$/.test(String(b?.amount ?? "").trim())) return { error: "Amount must be in AED, e.g. 450 or 450.50" };
  const amountFils = Math.round(Number(String(b.amount).trim()) * 100);
  if (amountFils < 1 || amountFils > EXPENSE_MAX_FILS) return { error: "Amount must be more than AED 0 and at most AED 1,000,000" };
  return { description, amountFils };
}

async function dinnerCash(req, sql, dinnerId, part, expenseId) {
  if (!UUID.test(dinnerId) || (expenseId && !UUID.test(expenseId))) return err(404, "Not found");
  if (part === "cash") return req.method === "GET" && !expenseId ? cashSummary(sql, dinnerId) : err(404, "Not found");
  // Every write bumps dinners.cash_version in the same transaction (which also lines up concurrent writes on the
  // dinner row). Summaries carry the version, so the dashboard can ignore a response older than one it has shown.
  const bump = (tx) => tx.query("update dinners set cash_version = cash_version + 1 where id = $1 returning id", [dinnerId]);
  if (req.method === "DELETE" && expenseId) {
    const [, gone] = await sql.transaction((tx) => [bump(tx),
      tx.query("delete from expenses where id = $1 and dinner_id = $2 returning id", [expenseId, dinnerId])]);
    return gone.length ? cashSummary(sql, dinnerId) : err(404, "That expense isn’t on this dinner.");
  }
  if (req.method !== (expenseId ? "PUT" : "POST")) return err(404, "Not found");
  const body = await req.json().catch(() => null);
  const v = validateExpense(body);
  if (v.error) return err(400, v.error);
  // Both statements name the dinner, so an expense can only be added to, or corrected on, its own dinner.
  if (expenseId) {
    const [, row] = await sql.transaction((tx) => [bump(tx),
      tx.query("update expenses set description = $3, amount_fils = $4, updated_at = now() where id = $1 and dinner_id = $2 returning id",
        [expenseId, dinnerId, v.description, v.amountFils])]);
    return row.length ? cashSummary(sql, dinnerId) : err(404, "That expense isn’t on this dinner.");
  }
  // Add is safe to retry: the dashboard sends a new id with each submission and the same id when it retries one whose
  // answer was lost. A retry finds its row already there and changes nothing; a new submission with the same
  // description and amount gets its own id, so it is a second row.
  if (!UUID.test(body?.id ?? "")) return err(400, "Send an id (a new UUID) with each new expense");
  const [dinner, inserted, [row]] = await sql.transaction((tx) => [bump(tx),
    tx.query(`insert into expenses (id, dinner_id, description, amount_fils) select $4, id, $2, $3 from dinners where id = $1
              on conflict (id) do nothing returning id`, [dinnerId, v.description, v.amountFils, body.id]),
    tx.query("select dinner_id, description, amount_fils from expenses where id = $1", [body.id])]);
  if (!dinner.length) return err(404, "Dinner not found");
  if (inserted.length) return cashSummary(sql, dinnerId, 201);
  if (row.dinner_id !== dinnerId || row.description !== v.description || row.amount_fils !== v.amountFils)
    return err(409, "That expense was already added with different details. The list has been refreshed; correct it there.");
  return cashSummary(sql, dinnerId); // the same submission again: already added
}

async function cashSummary(sql, id, status = 200) {
  const [[d], [pay], refunds, prices, expenses] = await sql.transaction((tx) => [
    tx.query("select price_fils, cash_version from dinners where id = $1", [id]),
    tx.query(
      `select coalesce(sum(p.amount_fils) filter (where not p.test), 0)::int as live_fils, count(*) filter (where not p.test)::int as live_n,
              coalesce(sum(p.amount_fils) filter (where p.test), 0)::int as test_fils, count(*) filter (where p.test)::int as test_n,
              coalesce(sum(p.amount_fils) filter (where not p.test and p.${OWED}), 0)::int as owed_fils,
              count(*) filter (where not p.test and p.${OWED})::int as owed_n,
              coalesce(sum(p.amount_fils) filter (where not p.test and p.refunded_at is not null), 0)::int as back_fils,
              count(*) filter (where not p.test and p.refunded_at is not null)::int as back_n,
              coalesce(sum(p.amount_fils) filter (where p.test and p.refunded_at is not null), 0)::int as test_back_fils,
              count(*) filter (where p.test and p.refunded_at is not null)::int as test_back_n
       from payments p join bookings b on b.id = p.booking_id where b.dinner_id = $1 and p.status = 'completed'`, [id]),
    tx.query(
      `select ${REFUND_STATE} as status, p.test is false as live, count(*)::int as n, sum(r.amount_fils)::int as fils
       from refunds r join bookings b on b.id = r.booking_id left join payments p on p.id = r.payment_id
       where b.dinner_id = $1 group by 1, 2`, [id]),
    tx.query(
      `select b.unit_price_fils, sum(b.seats)::int as seats from bookings b left join payments p on p.id = b.confirmed_payment_id
       where b.dinner_id = $1 and b.status = 'confirmed' and p.test is not true group by 1 order by 1`, [id]),
    tx.query("select id, description, amount_fils, updated_at from expenses where dinner_id = $1 order by created_at, id", [id]),
  ], { isolationLevel: "RepeatableRead", readOnly: true }); // one snapshot: the version matches the totals
  if (!d) return err(404, "Dinner not found");
  const refund = (live, st) => {
    const r = refunds.find((x) => x.live === live && x.status === st);
    return { fils: r?.fils ?? 0, count: r?.n ?? 0 };
  };
  const expensesFils = expenses.reduce((n, e) => n + e.amount_fils, 0);
  // Refunds marked by the host: for cancellations, plus late or extra payments sent back.
  const plus = (r, fils, n) => ({ fils: r.fils + fils, count: r.count + n });
  const completed = plus(refund(true, "completed"), pay.back_fils, pay.back_n);
  return json({
    cashVersion: d.cash_version,
    priceFils: d.price_fils,
    bookedPrices: prices.map((p) => ({ unitPriceFils: p.unit_price_fils, seats: p.seats })),
    live: {
      capturedFils: pay.live_fils, payments: pay.live_n,
      refunds: { completed, due: refund(true, "due") },
      owedBack: { fils: pay.owed_fils, count: pay.owed_n },
      expensesFils, balanceFils: pay.live_fils - completed.fils - expensesFils,
    },
    test: { capturedFils: pay.test_fils, payments: pay.test_n,
      refunds: { completed: plus(refund(false, "completed"), pay.test_back_fils, pay.test_back_n), due: refund(false, "due") } },
    expenses: expenses.map((e) => ({ id: e.id, description: e.description, amountFils: e.amount_fils, updatedAt: new Date(e.updated_at).toISOString() })),
  }, status);
}

async function saveMenu(sql, id, body) {
  const v = validateMenu(body);
  if (v.error) return err(400, v.error);
  // As for the details: a menu edited from an older copy (updatedAt) is refused. now() is the same for the whole
  // transaction, so the later statements run only if this save went through.
  const base = isoOrNull(body.updatedAt), mine = "exists (select 1 from dinners where id = $1 and updated_at = now())";
  const [updated, , , [exists]] = await sql.transaction((tx) => [
    tx.query(`update dinners d set menu_confirmed = $2, updated_at = now() where d.id = $1 and not ${STALE("$3")} returning d.updated_at`, [id, v.confirmed, base]),
    tx.query(`delete from menu_items where dinner_id = $1 and ${mine}`, [id]),
    tx.query(
      `insert into menu_items (dinner_id, position, course, name, description)
       select $1, m.position, m.course, m.name, m.description from jsonb_to_recordset($2::jsonb) as m(position int, course text, name text, description text)
       where ${mine}`,
      [id, JSON.stringify(v.items)]),
    tx.query("select 1 from dinners where id = $1", [id]),
  ]);
  if (!updated.length) return exists ? json({ stale: true, error: STALE_DINNER }, 409) : err(404, "Dinner not found");
  return json({ updatedAt: new Date(updated[0].updated_at).toISOString(), menuConfirmed: v.confirmed, menu: v.items.map(({ position, ...rest }) => rest) });
}

// The supplied photography the host can choose from. `showsPeople` is set from the photos themselves (guests or team
// members other than the host are visible) and can't be changed by the host. Photos with people are stored under
// public/photos/ and served only through servePhoto() below; the rest are plain static assets.
const PHOTO_LIBRARY = [
  { file: "dsc05399", alt: "A long candlelit table set for dinner, seen through an arch under strings of lights", showsPeople: false },
  { file: "dsc05402", alt: "A place setting with a printed card on the plate, candles and glasses", showsPeople: false },
  { file: "dsc05394", alt: "The host plating baked pasta onto rows of white plates", showsPeople: false },
  { file: "dsc05418", alt: "Guests talking along the candlelit table under strung lights", showsPeople: true },
  { file: "dsc05437", alt: "Plates of crisp pastry rolls with pomegranate seeds", showsPeople: false },
  { file: "dsc05420", alt: "A guest filling in a prompt card about a childhood dish", showsPeople: true },
  { file: "dsc05432", alt: "The host standing at the table, talking with guests", showsPeople: true },
  { file: "dsc05384", alt: "The host and her team plating dishes along a long table", showsPeople: true },
  { file: "dsc05413", alt: "Rows of plates of stuffed vine leaves with lemon and pomegranate", showsPeople: false },
  { file: "dsc05431", alt: "Guests talking around the candlelit table", showsPeople: true },
  { file: "dsc05410", alt: "The long dinner table under strung lights, candles lit before guests arrive", showsPeople: false },
  { file: "dsc05389", alt: "The host smiling, holding two plates of baked pasta", showsPeople: false },
  { file: "dsc05401", alt: "The long table set with candles and glasses under strung lights, before guests arrive", showsPeople: false },
  { file: "dsc05390", alt: "The host smiling in her apron, holding two plates of baked pasta", showsPeople: false },
].map((p) => ({ ...p, path: `/${p.showsPeople ? "photos" : "assets"}/${p.file}` }));
const LIBRARY = new Map(PHOTO_LIBRARY.map((p) => [p.file, p]));
const PEOPLE = PHOTO_LIBRARY.filter((p) => p.showsPeople).map((p) => p.file);

// Fixed homepage photos that show guests: the original appears only while approved; otherwise an approved substitute.
const FIXED_SLOTS = {
  nextTable: { label: "The Next Table", file: "dsc05431", substitute: "dsc05401" },
};
const ALBUM_MAX = 12;
const LATEST = 4; // Past dinners on the homepage: the newest published photos
// Photos the homepage already shows in its own places (index.html: hero, host portrait, menu). Past dinners skips them,
// and the fixed slots' current photos, so the page never repeats a shot; they still appear in the Photo Album.
const ON_HOMEPAGE = new Set(["dsc05399", "dsc05389", "dsc05413"]);

const eligible = (row, approved) => row.published && (!LIBRARY.get(row.file)?.showsPeople || approved.has(row.file));
const photoOut = (file, extra = {}) => ({ file, path: LIBRARY.get(file).path, alt: LIBRARY.get(file).alt, ...extra });
const fixedOut = (approved) => Object.fromEntries(Object.entries(FIXED_SLOTS).map(([slot, s]) => {
  const use = approved.has(s.file) ? s.file : s.substitute;
  return [slot, photoOut(use, { substitute: use !== s.file })];
}));

// One public collection. The Photo Album shows every eligible photo in album order; Past dinners on the homepage shows
// the LATEST most recently published of the same photos. published_at comes from db/public-album.sql; rows are read
// whole (to_jsonb) so this also runs before that migration, when "most recent" falls back to album order.
// No approval data or dates leave here.
const ALBUM_ROWS = "select to_jsonb(a) as r from album_photos a order by position";
export function publicPhotos(rows, approved) {
  const photos = rows.filter((r) => eligible(r, approved));
  const shown = new Set([...ON_HOMEPAGE, ...Object.values(fixedOut(approved)).map((p) => p.file)]);
  const at = (r) => (r.published_at ? Date.parse(r.published_at) : -Infinity);
  const latest = photos.filter((r) => !shown.has(r.file)).sort((x, y) => at(y) - at(x)).slice(0, LATEST).map((r) => r.file); // stable: ties keep album order
  return { photos: photos.map((r) => ({ file: r.file, path: LIBRARY.get(r.file).path, caption: r.caption, alt: r.alt })), latest };
}

export async function publicAlbum(sql) {
  const [rows, perms] = await sql.transaction((tx) => [
    tx.query(ALBUM_ROWS),
    tx.query("select file from photo_permissions where approved"),
  ]);
  const approved = new Set(perms.map((p) => p.file));
  const fixed = Object.fromEntries(Object.entries(fixedOut(approved)).map(([k, v]) => [k, { file: v.file, path: v.path, alt: v.alt }]));
  return { ...publicPhotos(rows.map((x) => x.r), approved), fixed };
}

const albumState = (meta, rows, perms) => ({
  version: meta.version,
  album: rows.map((r) => ({ file: r.file, caption: r.caption, alt: r.alt, published: r.published, publishedAt: r.published_at ?? null })),
  permissions: Object.fromEntries(PEOPLE.map((f) => [f, perms.some((p) => p.file === f && p.approved)])),
  library: PHOTO_LIBRARY, fixed: FIXED_SLOTS, latest: LATEST, onHomepage: [...ON_HOMEPAGE], max: ALBUM_MAX,
});

export async function adminAlbum(sql) {
  const [[meta], rows, perms] = await sql.transaction((tx) => [
    tx.query("select version from album_meta where id"),
    tx.query(ALBUM_ROWS),
    tx.query("select file, approved from photo_permissions"),
  ]);
  return albumState(meta ?? { version: 0 }, rows.map((x) => x.r), perms);
}

export function validateAlbum(b) {
  if (!b || !Array.isArray(b.photos) || !Number.isInteger(b.version)) return { error: "Send { version, photos, permissions }" };
  if (b.photos.length > ALBUM_MAX) return { error: `The album can hold at most ${ALBUM_MAX} photos` };
  const seen = new Set(), photos = [];
  for (const [i, p] of b.photos.entries()) {
    const lib = LIBRARY.get(p?.file);
    if (!lib) return { error: `Photo ${i + 1} isn’t in the supplied library` };
    if (seen.has(p.file)) return { error: `Photo ${i + 1} is already in the album` };
    seen.add(p.file);
    const caption = String(p.caption ?? "").trim(), alt = String(p.alt ?? "").trim() || lib.alt;
    if (caption.length > 80) return { error: `Photo ${i + 1}: the caption can be up to 80 characters` };
    if (alt.length > 200) return { error: `Photo ${i + 1}: the description can be up to 200 characters` };
    photos.push({ position: i + 1, file: p.file, caption, alt, published: p.published === true });
  }
  const permissions = {};
  for (const [file, ok] of Object.entries(b.permissions ?? {})) {
    if (!PEOPLE.includes(file)) return { error: `${file} doesn’t need a permission` };
    if (typeof ok !== "boolean") return { error: "Permissions must be true or false" };
    permissions[file] = ok;
  }
  return { version: b.version, photos, permissions };
}

// When each photo was published: kept from the stored row while it stays published, now when it is newly published,
// cleared when it is unpublished.
export const stampPublished = (prev, photos, now) => {
  const was = new Map(prev.map((r) => [r.file, r]));
  return photos.map((p) => ({ ...p, published_at: !p.published ? null : (was.get(p.file)?.published && was.get(p.file).published_at) || now }));
};

// Replace-all save, serialised on the album_meta row: a save names the version it was edited from, and only applies
// if that is still current. The saved (or, on a conflict, the current) state is read back in the same transaction.
// The stored rows are read first for their publish dates; if another save lands in between, the version check refuses
// this one. Rows are written through jsonb_populate_recordset, which leaves out published_at before the migration.
export async function saveAlbum(sql, body) {
  const v = validateAlbum(body);
  if (v.error) return err(400, v.error);
  const prev = (await sql.query(ALBUM_ROWS)).map((x) => x.r);
  const photos = stampPublished(prev, v.photos, new Date().toISOString());
  const saveId = crypto.randomUUID();
  const mine = "exists (select 1 from album_meta where id and save_id = $1)";
  const res = await sql.transaction((tx) => [
    tx.query("select version from album_meta where id for update"),
    tx.query("update album_meta set version = version + 1, save_id = $2 where id and version = $1", [v.version, saveId]),
    tx.query(`delete from album_photos where ${mine}`, [saveId]),
    tx.query(
      `insert into album_photos select * from jsonb_populate_recordset(null::album_photos, $2::jsonb) where ${mine}`,
      [saveId, JSON.stringify(photos)]),
    tx.query(
      `insert into photo_permissions (file, approved, updated_at)
       select key, value::boolean, now() from jsonb_each_text($2::jsonb) where ${mine}
       on conflict (file) do update set approved = excluded.approved, updated_at = now()
       where photo_permissions.approved is distinct from excluded.approved`,
      [saveId, JSON.stringify(v.permissions)]),
    tx.query("select version, save_id = $1 as saved from album_meta where id", [saveId]),
    tx.query(ALBUM_ROWS),
    tx.query("select file, approved from photo_permissions"),
  ]);
  const [meta] = res[5], state = albumState(meta, res[6].map((x) => x.r), res[7]);
  if (!meta.saved) {
    return json({ error: "The album was changed somewhere else since you opened it. Reload the album to see the latest version, then make your changes again.", ...state }, 409);
  }
  return json(state);
}

// /photos/* — image files of photos with people. Served to anyone only while the photo's permission is approved,
// and to the signed-in host as a private preview. Every variant (JPEG and each WebP width) goes through here.
const PHOTO_FILE = /^\/photos\/(dsc\d{5})(?:-(?:480|800|1200))?\.(?:webp|jpg)$/;
export async function servePhoto(req, env, url, sql = neon(env.DATABASE_URL)) {
  const notFound = () => new Response("Not found", { status: 404, headers: { "cache-control": "no-store" } });
  const file = url.pathname.match(PHOTO_FILE)?.[1];
  if (!file || !LIBRARY.get(file)?.showsPeople || !["GET", "HEAD"].includes(req.method)) return notFound();
  const [perm] = await sql.query("select approved from photo_permissions where file = $1", [file]);
  let cache = "public, max-age=0, must-revalidate"; // revalidated each time, so a revoked permission takes effect at once
  if (!perm?.approved) {
    const user = await sessionUser(req, env);
    if (!user || !isHost(user, env)) return notFound();
    cache = "private, no-store";
  }
  const asset = await env.ASSETS.fetch(new Request(url.toString(), { method: req.method }));
  if (!asset.ok) return notFound();
  const out = new Response(asset.body, asset);
  out.headers.set("cache-control", cache);
  out.headers.delete("etag");
  return out;
}

// ---------- Private dinner photo album (docs: private dinner photo album spec) ----------
// Each eligible booking has a private album link: /album#<id>.<HMAC("album:" + id)> (same secret as Manage Booking,
// its own purpose, so it opens neither Manage Booking nor the survey, and they don't open it). Whoever holds the link
// shares that booking's access and its one photo. Every request, image reads included, checks the link, the booking's
// eligibility and the dinner, so a link only ever reaches its own dinner's album. Guests see approved photos only (their
// own submission shows as a status, without the image); the host sees everything.
// Images and records are both in Neon (guest_photos.data, compressed by the page to at most 512 KB). PHOTO_ALBUM
// ("true") turns the album on (local development and the preview); without it (production until approved) it is off: no
// guest page, no email link, no cleanup, and the host's Photo album area works without touching guest_photos.
const albumOn = (env) => env.PHOTO_ALBUM === "true";
const ALBUM_SHOWN = 30;                     // approved photos shown per dinner
const PHOTO_MAX_BYTES = 512 * 1024;         // per photo, after the page compresses it; also the schema's limit
const STORAGE_CAP = 100 * 1024 * 1024;      // all guest photos on the site together
const PHOTO_DAYS = 30;                      // a photo expires this many days after upload
// The storage pool limits and cleans up: the whole site. This Worker always uses it; only the checks' own local entry
// (scripts/album-test-worker.js, never deployed) passes a pool limited to fixture dinners, so its uploads, expiry and
// quota never reach other photos. No request or variable can change it here.
export const ALBUM_SITE = Object.freeze({ scope: null, cap: STORAGE_CAP });
// In the pool: every photo, or with a scope only photos of dinners with that venue label. $N is the scope parameter.
const IN_POOL = (n) => `($${n}::text is null or g.dinner_id in (select id from dinners where venue = $${n}))`;
// Live = not yet expired. An expired photo is never shown or served, whether or not cleanup has reached it yet.
const LIVE = `g.uploaded_at > now() - interval '${PHOTO_DAYS} days'`;
// Deadlines from the dinner's date in Dubai: uploads close at the end of the 30th day after dinner. The album closes
// 30 days later, when the last photo it can hold has expired (midnight, Dubai time).
const DINNER_DAY = `date_trunc('day', d.starts_at at time zone 'Asia/Dubai')`;
const UPLOADS_CLOSE = `((${DINNER_DAY} + interval '31 days') at time zone 'Asia/Dubai')`;
const VIEWING_CLOSE = `((${DINNER_DAY} + interval '${31 + PHOTO_DAYS} days') at time zone 'Asia/Dubai')`;
// Confirmed and paid, not a whole-party no-show, dinner started. Cancelled bookings fail status = 'confirmed'.
const ALBUM_OPEN = `b.status = 'confirmed' and b.no_show_at is null and p.ziina_id is not null and p.resolution = 'confirmed'
  and d.starts_at <= now()`;
const ALBUM_LINK = "This album link isn’t valid.";
// Uploads take this lock first, so the one-per-booking and storage checks see every upload that finished before.
// ponytail: one lock for all uploads on the site; fine at supper-club volume, per-dinner locks if it ever isn't.
const UPLOAD_LOCK = "select pg_advisory_xact_lock(hashtext('aabali.guest_photos'))";

// Cleanup, in the pool only. 1. Expired photos whose dinner's upload window has closed: the row goes (image and
// record). 2. Expired photos while the window is still open: the image goes (data null, 0 bytes) and the record stays,
// so the booking's one upload stays used until the window closes; step 1 deletes it then. Only guest_photos rows.
const cleanupQueries = (tx, scope) => [
  tx.query(
    `delete from guest_photos g using dinners d where d.id = g.dinner_id and ${IN_POOL(1)}
       and g.uploaded_at <= now() - interval '${PHOTO_DAYS} days' and now() >= ${UPLOADS_CLOSE} returning g.id`, [scope]),
  tx.query(
    `update guest_photos g set data = null, bytes = 0
     where ${IN_POOL(1)} and g.uploaded_at <= now() - interval '${PHOTO_DAYS} days' and g.data is not null returning g.id`, [scope]),
];
// The scheduled job (production) runs it for the whole site; uploads and album views run it too, so the preview (no
// scheduled job) cleans up as well. `scope` (checks only) limits it to dinners with that venue label.
export async function cleanupGuestPhotos(sql, scope = null) {
  const [removed, emptied] = await sql.transaction((tx) => cleanupQueries(tx, scope));
  return { removed: removed.length, emptied: emptied.length };
}

// Bytes still free in the pool: the cap minus live photos.
export async function storageRoom(sql, pool = ALBUM_SITE) {
  const [r] = await sql.query(`select greatest(0, $2::bigint - coalesce(sum(g.bytes), 0))::bigint as room from guest_photos g where ${LIVE} and ${IN_POOL(1)}`,
    [pool.scope, pool.cap]);
  return Number(r.room);
}

async function albumBooking(sql, env, req) {
  const id = await manageBookingId(sql, env, req.headers.get("x-album-token"), "album");
  if (!id) return null;
  const [b] = await sql.query(
    `select b.id, b.dinner_id, b.seats, d.starts_at, ${UPLOADS_CLOSE} as uploads_close, ${VIEWING_CLOSE} as viewing_close,
            now() < ${UPLOADS_CLOSE} as uploads_open, now() < ${VIEWING_CLOSE} as viewing_open
     from bookings b join dinners d on d.id = b.dinner_id join payments p on p.id = b.confirmed_payment_id
     where b.id = $1 and ${ALBUM_OPEN}`, [id]);
  return b ?? null;
}

async function albumView(sql, b, pool) {
  const [photos, [u]] = await sql.transaction((tx) => [
    tx.query(
      `select g.id, g.status, g.booking_id = $2 as mine, g.public_ok, g.uploaded_at,
              g.uploaded_at + interval '${PHOTO_DAYS} days' as expires_at from guest_photos g
       where g.dinner_id = $1 and ${LIVE} and (g.status = 'approved' or g.booking_id = $2)
       order by coalesce(g.reviewed_at, g.uploaded_at), g.id`, [b.dinner_id, b.id]),
    // The booking's upload counts while its record exists, expired or not (cleanup keeps it until uploads close).
    tx.query("select count(*)::int as used from guest_photos where booking_id = $1", [b.id]),
  ]);
  const iso = (t) => t && new Date(t).toISOString();
  const mine = photos.filter((p) => p.mine);
  return {
    reference: bookingRef(b.id), startsAt: iso(b.starts_at), uploadsOpen: b.uploads_open, viewingOpen: b.viewing_open,
    uploadsClose: iso(b.uploads_close), viewingClose: iso(b.viewing_close), maxBytes: PHOTO_MAX_BYTES, photoDays: PHOTO_DAYS,
    allowance: { used: u.used, max: 1 }, storageRoom: await storageRoom(sql, pool),
    album: photos.filter((p) => p.status === "approved").map((p) => ({ id: p.id, expiresAt: iso(p.expires_at) })),
    mine: mine.map((p) => ({ id: p.id, status: p.status, publicOk: p.public_ok, at: iso(p.uploaded_at), expiresAt: iso(p.expires_at) })),
  };
}

// The first bytes decide the type, not the file name or the browser's label. HEIC is refused with its own message:
// the album page converts photos to JPEG where the browser can read them (iPhone Safari can).
export function sniffImage(u8) {
  const at = (i, s) => [...s].every((c, k) => u8[i + k] === c.charCodeAt(0));
  if (u8[0] === 0xff && u8[1] === 0xd8 && u8[2] === 0xff) return "image/jpeg";
  if (u8[0] === 0x89 && at(1, "PNG")) return "image/png";
  if (at(0, "RIFF") && at(8, "WEBP")) return "image/webp";
  if (at(4, "ftyp") && ["heic", "heix", "hevc", "heif", "mif1", "msf1"].some((t) => at(8, t))) return "heic";
  return null;
}

// Image bytes travel to and from Neon as base64 text (decode/encode in SQL).
const toBase64 = (u8) => { let s = ""; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000)); return btoa(s); };
const fromBase64 = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)); // atob skips the line breaks encode() adds

export async function photoAlbum(req, path, sql, env, url, pool = ALBUM_SITE) {
  if (!albumOn(env)) return err(503, "Photo sharing isn’t available yet.");
  if (req.method !== "GET" && !sameOrigin(req, url)) return err(403, "Cross-site request refused");
  const b = await albumBooking(sql, env, req);
  if (!b) return err(404, ALBUM_LINK);
  if (!b.viewing_open) return json({ closed: true, viewingClose: new Date(b.viewing_close).toISOString(), reference: bookingRef(b.id) }, 410);

  if (path === "/api/photo-album" && req.method === "GET") {
    await cleanupGuestPhotos(sql, pool.scope);
    return json(await albumView(sql, b, pool));
  }

  const img = path.match(/^\/api\/photo-album\/photos\/([0-9a-f-]{36})$/);
  if (img && req.method === "GET") {
    // Approved, unexpired photos of this dinner only. A pending photo, even the holder's own, opens only for the host.
    const [p] = await sql.query(
      `select g.content_type, encode(g.data, 'base64') as b64 from guest_photos g
       where g.id = $1 and g.dinner_id = $2 and g.status = 'approved' and ${LIVE} and g.data is not null`, [img[1], b.dinner_id]);
    return p ? photoResponse(p) : err(404, "Photo not found");
  }

  if (path === "/api/photo-album/photos" && req.method === "POST") return uploadPhoto(req, sql, b, pool);
  return err(404, "Not found");
}

const photoResponse = (p) => new Response(fromBase64(p.b64), { headers: { "content-type": p.content_type,
  "cache-control": "private, no-store", "content-disposition": "inline", "content-security-policy": "default-src 'none'", ...SECURITY_HEADERS } });

// One photo per booking, raw bytes in the body. x-photo-id is chosen by the page for the file and reused on a retry, so
// a resend after a lost answer returns the saved photo instead of counting twice. The insert is one transaction: take
// the upload lock, clean up the pool (no scheduled job needed), then insert only if this booking has no photo record
// (an expired one still counts until uploads close) and the pool stays within its cap with this photo's actual size.
// The unique index on booking_id backs up the first rule.
async function uploadPhoto(req, sql, b, pool) {
  if (!b.uploads_open) return err(403, "Uploads for this dinner have closed. The album stays open to view.");
  const id = req.headers.get("x-photo-id") ?? "";
  if (!UUID.test(id)) return err(400, "Missing photo id");
  const tooLarge = "This photo is too large. Each photo can be up to 512 KB after the page shrinks it.";
  if (Number(req.headers.get("content-length") ?? 0) > PHOTO_MAX_BYTES) return err(413, tooLarge);
  const bytes = new Uint8Array(await req.arrayBuffer());
  if (!bytes.length) return err(400, "The photo arrived empty. Please try again.");
  if (bytes.length > PHOTO_MAX_BYTES) return err(413, tooLarge);
  const type = sniffImage(bytes);
  if (type === "heic") return err(415, "This photo is in HEIC format, which this browser couldn’t convert. Open the album on your iPhone, or save the photo as JPEG, then try again.");
  if (!type) return err(415, "Only photos can be uploaded (JPEG, PNG or WebP).");
  const publicOk = req.headers.get("x-public-ok") === "true";

  const [, , , inserted] = await sql.transaction((tx) => [
    tx.query(UPLOAD_LOCK),
    ...cleanupQueries(tx, pool.scope),
    tx.query(
      `insert into guest_photos (id, dinner_id, booking_id, content_type, bytes, data, public_ok)
       select $1, $2, $3, $4, $5::int, decode($6, 'base64'), $7
       where not exists (select 1 from guest_photos where id = $1 or booking_id = $3)
         and (select coalesce(sum(g.bytes), 0) from guest_photos g where ${IN_POOL(8)}) + $5::int <= $9::bigint
       returning id`, [id, b.dinner_id, b.id, type, bytes.length, toBase64(bytes), publicOk, pool.scope, pool.cap]),
  ]);
  if (inserted.length) return json({ id, status: "pending", ...(await albumView(sql, b, pool)) }, 201);

  // Not inserted: a retry of this upload, this booking's photo already shared, or no room for this photo's size.
  const [row] = await sql.query(
    `select id, booking_id, status, ${LIVE.replaceAll("g.", "")} as live from guest_photos where id = $1 or booking_id = $2 order by id = $1 desc limit 1`, [id, b.id]);
  const v = await albumView(sql, b, pool);
  if (row?.booking_id === b.id && row.id === id && row.live) return json({ id, status: row.status, ...v }); // a resend: answer from the saved photo
  if (row?.booking_id === b.id) return json({ error: row.live ? "This booking has already shared its photo. Thank you!"
    : "This booking’s photo has already been shared and has now expired. Each booking can share one photo.", code: "one_per_booking", ...v }, 409);
  if (row) return err(409, "Please choose the photo again.");
  return json({ error: v.storageRoom >= PHOTO_MAX_BYTES / 16 ? `The album has room for photos up to ${Math.floor(v.storageRoom / 1024)} KB right now. Please try a smaller photo, or try again in a few days.`
    : "The album can’t take more photos right now. Please try again in a few days.", code: "storage_full", ...v }, 409);
}

// ---- Host: the guest photo review queue (inside the Photo album area) ----
async function adminGuestPhotos(req, path, sql, env, url) {
  const L = { perBooking: 1, shown: ALBUM_SHOWN, maxBytes: PHOTO_MAX_BYTES, storageCap: STORAGE_CAP, photoDays: PHOTO_DAYS };
  if (!albumOn(env)) return path === "/api/admin/guest-photos" && req.method === "GET"
    ? json({ enabled: false, limits: L, dinners: [], photos: [] }) : err(404, "Guest photos are off on this site");
  if (path === "/api/admin/guest-photos" && req.method === "GET") {
    const dinner = url.searchParams.get("dinner");
    if (dinner && !UUID.test(dinner)) return err(400, "Unknown dinner");
    const [dinnersList, photos] = await sql.transaction((tx) => [
      tx.query(
        `select d.id, d.starts_at, d.venue, ${UPLOADS_CLOSE} as uploads_close, ${VIEWING_CLOSE} as viewing_close,
                count(g.id) filter (where g.status = 'pending')::int as pending,
                count(g.id) filter (where g.status = 'approved')::int as approved
         from dinners d left join guest_photos g on g.dinner_id = d.id and ${LIVE}
         where d.starts_at <= now() and (g.id is not null or now() < ${VIEWING_CLOSE})
         group by d.id order by d.starts_at desc`),
      tx.query(
        `select g.id, g.dinner_id, g.booking_id, g.status, g.public_ok, g.people_cleared, g.public_selected, g.bytes,
                g.uploaded_at, g.reviewed_at, g.uploaded_at + interval '${PHOTO_DAYS} days' as expires_at
         from guest_photos g where ${LIVE} and ($1::uuid is null or g.dinner_id = $1)
         order by g.status = 'pending' desc, coalesce(g.reviewed_at, g.uploaded_at) desc limit 500`, [dinner]),
    ]);
    const iso = (t) => t && new Date(t).toISOString();
    return json({
      enabled: true, limits: L, storageUsed: STORAGE_CAP - await storageRoom(sql),
      dinners: dinnersList.map((d) => ({ id: d.id, startsAt: iso(d.starts_at), venue: d.venue, uploadsClose: iso(d.uploads_close),
        viewingClose: iso(d.viewing_close), pending: d.pending, approved: d.approved })),
      photos: photos.map((p) => ({ id: p.id, dinnerId: p.dinner_id, reference: bookingRef(p.booking_id), status: p.status,
        publicOk: p.public_ok, peopleCleared: p.people_cleared, publicSelected: p.public_selected, bytes: p.bytes,
        uploadedAt: iso(p.uploaded_at), reviewedAt: iso(p.reviewed_at), expiresAt: iso(p.expires_at) })),
    });
  }
  const img = path.match(/^\/api\/admin\/guest-photos\/([0-9a-f-]{36})\/image$/);
  if (img && req.method === "GET") {
    const [p] = await sql.query(`select g.content_type, encode(g.data, 'base64') as b64 from guest_photos g where g.id = $1 and ${LIVE} and g.data is not null`, [img[1]]);
    return p ? photoResponse(p) : err(404, "Photo not found");
  }
  const m = path.match(/^\/api\/admin\/guest-photos\/([0-9a-f-]{36})$/);
  if (m && req.method === "POST") return reviewPhoto(sql, m[1], await req.json().catch(() => null));
  return err(404, "Not found");
}

// approve (pending, or back from not added / removed; `replace` swaps an approved photo out of a full album), reject
// (pending), remove (approved). Permission fields: peopleCleared, publicSelected (needs the uploader's public-use choice
// and peopleCleared), publicOk: false (records the uploader withdrawing public use). Expired photos can't be changed.
async function reviewPhoto(sql, id, body) {
  const action = body?.action;
  const [p] = await sql.query(`select g.dinner_id, g.status from guest_photos g where g.id = $1 and ${LIVE}`, [id]);
  if (!p) return err(404, "Photo not found");
  if (action === "approve") {
    const replace = body.replace ?? null;
    if (replace !== null && !UUID.test(replace)) return err(400, "Choose the photo to swap out");
    // One statement after the dinner lock, so the swap and the approval happen together or not at all. A named swap
    // must be an approved, unexpired photo of the same dinner.
    const res = await sql.transaction((tx) => [
      tx.query("select id from dinners where id = $1 for no key update", [p.dinner_id]),
      tx.query(
        `with t as (select id from guest_photos g where g.id = $1 and g.dinner_id = $3 and g.status in ('pending', 'rejected', 'removed') and ${LIVE}),
              r as (select id from guest_photos g where $2::uuid is not null and g.id = $2 and g.dinner_id = $3 and g.status = 'approved' and ${LIVE}),
              shown as (select count(*) as n from guest_photos g where g.dinner_id = $3 and g.status = 'approved' and ${LIVE})
         update guest_photos g set status = case when g.id = $1 then 'approved' else 'removed' end, reviewed_at = now(),
           public_selected = g.public_selected and g.id = $1
         where (g.id in (select id from t) or g.id in (select id from r))
           and exists (select 1 from t)
           and ($2::uuid is null or exists (select 1 from r))
           and (select n from shown) - (select count(*) from r) < ${ALBUM_SHOWN}
         returning g.id, g.status`, [id, replace, p.dinner_id]),
    ]);
    if (!res[1].some((r) => r.id === id)) {
      const [{ shown }] = await sql.query(
        `select count(*)::int as shown from guest_photos g where g.dinner_id = $1 and g.status = 'approved' and ${LIVE}`, [p.dinner_id]);
      return err(409, replace ? "That swap couldn’t be made: the photo to swap out is no longer in the album. Reload the list."
        : shown >= ALBUM_SHOWN ? `This dinner’s album already shows ${ALBUM_SHOWN} photos. Choose one to swap out.`
        : "This photo can’t be approved from its current state. Reload the list.");
    }
    return json({ id, status: "approved", swappedOut: res[1].find((r) => r.id !== id)?.id ?? null });
  }
  if (action === "reject" || action === "remove") {
    const from = action === "reject" ? "pending" : "approved", to = action === "reject" ? "rejected" : "removed";
    const [row] = await sql.query(
      `update guest_photos g set status = $3, reviewed_at = now(), public_selected = false where g.id = $1 and g.status = $2 and ${LIVE} returning g.id`,
      [id, from, to]);
    return row ? json({ id, status: to }) : err(409, "This photo has changed since the list loaded. Reload the list.");
  }
  if (action === "permissions") {
    const bool = (v) => (v === undefined ? null : typeof v === "boolean" ? v : undefined);
    const people = bool(body.peopleCleared), selected = bool(body.publicSelected);
    if (people === undefined || selected === undefined || (body.publicOk !== undefined && body.publicOk !== false))
      return err(400, "Send peopleCleared or publicSelected as true or false; publicOk can only be withdrawn (false)");
    const [row] = await sql.query(
      `update guest_photos g set people_cleared = coalesce($2, people_cleared), public_ok = public_ok and not $4,
         public_selected = case when not coalesce($2, people_cleared) or $4 then false else coalesce($3, public_selected) end
       where g.id = $1 and ${LIVE}
         and (coalesce($3, false) = false or (public_ok and not $4 and coalesce($2, people_cleared)))
       returning id, public_ok, people_cleared, public_selected`, [id, people, selected, body.publicOk === false]);
    if (!row) return err(409, "A photo can be selected for public use only when its uploader allowed it and people in it have agreed.");
    return json({ id, publicOk: row.public_ok, peopleCleared: row.people_cleared, publicSelected: row.public_selected });
  }
  return err(400, "Unknown action");
}
