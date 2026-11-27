// Host dashboard. Auth goes through /api/auth/* (proxied to Neon Auth); dinners, bookings, menus and the album
// through /api/admin/*. Views are hash routes (#bookings, #kitchen, #details, #menu, #album); the selected dinner is
// shared by every dinner view.
const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const esc = (v) => String(v ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
let dinners = [];
// null = new, unsaved dinner. Remembered for this tab, so a reload or a view link keeps the same dinner.
let selectedId = (() => { try { return sessionStorage.getItem("aabali.admin.dinner"); } catch { return null; } })();
const remember = () => { try { selectedId ? sessionStorage.setItem("aabali.admin.dinner", selectedId) : sessionStorage.removeItem("aabali.admin.dinner"); } catch {} };
let signUp = false;

async function api(path, opts = {}) {
  const r = await fetch(path, { ...opts, headers: { "content-type": "application/json", ...opts.headers } });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(body?.error || body?.message || `Request failed (${r.status})`), { status: r.status });
  return body;
}

function show(id) {
  $("#gate").hidden = id === "dash";
  $("#dash").hidden = id !== "dash";
  for (const s of ["loading", "signin", "denied"]) $(`#${s}`).hidden = s !== id;
  if (id === "dash") showView();
  else $(`#${id} h1`)?.focus({ preventScroll: true });
}

function setWho(email, signedIn) {
  for (const el of $$("[data-who]")) el.textContent = email ?? "";
  for (const el of $$("[data-signout]")) el.hidden = !signedIn;
}

async function start() {
  try {
    const me = await api("/api/admin/me");
    setWho(me.email, true);
    await loadDinners();
    show("dash");
    loadAlbum(); // separate: if the album fails it shows its own retry and dinner management stays usable
  } catch (e) {
    if (e.status === 403) {
      const s = await api("/api/auth/get-session").catch(() => null);
      setWho(s?.user?.email, true);
      $("#user-id").textContent = s?.user?.id ?? "unknown";
      show("denied");
    } else {
      setWho("", false);
      show("signin");
    }
  }
}

// ---- Sign in / create account ----
$("#auth-mode").onclick = () => {
  signUp = !signUp;
  $("#name-field").hidden = !signUp;
  $("#auth-submit").textContent = signUp ? "Create account" : "Sign in";
  $("#auth-mode").textContent = signUp ? "Already have an account? Sign in" : "First time here? Create the host account";
  $("[name=password]").autocomplete = signUp ? "new-password" : "current-password";
};

$("#auth-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  $("#auth-error").textContent = "";
  $("#auth-submit").disabled = true;
  try {
    const body = { email: f.get("email"), password: f.get("password") };
    if (signUp) body.name = f.get("name") || f.get("email");
    await api(signUp ? "/api/auth/sign-up/email" : "/api/auth/sign-in/email", { method: "POST", body: JSON.stringify(body) });
    e.target.reset();
    await start();
  } catch (err) {
    $("#auth-error").textContent = err.message;
  } finally {
    $("#auth-submit").disabled = false;
  }
});

for (const b of $$("[data-signout]")) b.onclick = async () => {
  await api("/api/auth/sign-out", { method: "POST", body: "{}" }).catch(() => {});
  location.hash = "";
  start();
};

// ---- Views ----
const VIEWS = { bookings: "Bookings", kitchen: "Kitchen", details: "Dinner details", menu: "Menu", album: "Photo album" };
const viewName = () => (Object.hasOwn(VIEWS, location.hash.slice(1)) ? location.hash.slice(1) : "bookings");

function showView() {
  const v = viewName();
  if (location.hash !== `#${v}`) history.replaceState(null, "", `#${v}`); // unsupported link: show Bookings
  for (const k of Object.keys(VIEWS)) $(`#view-${k}`).hidden = k !== v;
  for (const a of $$("#nav a[href^='#']"))
    a.getAttribute("href") === `#${v}` ? a.setAttribute("aria-current", "page") : a.removeAttribute("aria-current");
  $("#nav-current").textContent = VIEWS[v];
  $("#dinner-bar").hidden = v === "album"; // the album is site-wide
  setNav(false);
  if (v === "bookings" || v === "kitchen") loadBookings();
  $(`#view-${v} h1`).focus({ preventScroll: true });
  scrollTo(0, 0);
}
window.addEventListener("hashchange", () => { if (!$("#dash").hidden) showView(); });

// Phone: the navigation folds into a menu button; on laptop the sidebar is always open (CSS).
function setNav(open) {
  $("#nav-toggle").setAttribute("aria-expanded", open);
  $("#nav").classList.toggle("open", open);
}
$("#nav-toggle").onclick = () => setNav($("#nav-toggle").getAttribute("aria-expanded") !== "true");
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && $("#nav").classList.contains("open")) { setNav(false); $("#nav-toggle").focus(); }
});

// ---- Dinners ----
const past = (d) => new Date(d.startsAt) <= Date.now();
const statusText = (d) => (d.status === "published" ? "Published" : "Draft") + (past(d) ? " · past" : "");
const shortDate = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Dubai", weekday: "short", day: "numeric", month: "short", year: "numeric" });
const shortTime = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Dubai", hour: "numeric", minute: "2-digit", hour12: true });
// Date, time, public venue label and status; dinners that still read the same get their reference added. The exact
// address never appears here.
const baseLabel = (d) => `${shortDate.format(new Date(d.startsAt))}, ${shortTime.format(new Date(d.startsAt))} · ${d.venue || "No venue yet"} · ${statusText(d)}`;
const label = (d) => {
  const base = baseLabel(d);
  return dinners.filter((x) => baseLabel(x) === base).length > 1 ? `${base} · ref ${d.id.slice(0, 6).toUpperCase()}` : base;
};
const selected = () => dinners.find((x) => x.id === selectedId);

async function loadDinners() {
  dinners = await api("/api/admin/dinners");
  if (selectedId === null || !dinners.some((d) => d.id === selectedId)) {
    // Open on the next dinner; fall back to the latest one.
    const upcoming = dinners.filter((d) => new Date(d.startsAt) > Date.now());
    const next = upcoming.find((d) => d.status === "published") ?? upcoming[0] ?? dinners.at(-1);
    selectedId = next?.id ?? null;
  }
  renderPicker();
  renderSelected();
}

function renderPicker() {
  remember();
  $("#pick").innerHTML = dinners.map((d) => `<option value="${d.id}">${label(d)}</option>`).join("")
    + (selectedId === null ? `<option value="" selected>New dinner (unsaved)</option>` : "");
  if (selectedId) $("#pick").value = selectedId;
  $("#pick").title = $("#pick").selectedOptions[0]?.textContent ?? "";
  const d = selected();
  $("#pick-status").textContent = d ? statusText(d) : "Not saved yet";
  $("#pick-status").className = `badge ${d?.status === "published" ? "badge-live" : ""}`;
}

$("#pick").onchange = () => { selectedId = $("#pick").value || null; renderPicker(); renderSelected(); };
$("#new").onclick = () => {
  selectedId = null; renderPicker(); renderSelected();
  if (viewName() !== "details") location.hash = "details";
  $("[name=date]").focus();
};

// Everything that follows the selected dinner.
function renderSelected() {
  renderDetails();
  renderMenu(selected());
  bookings = null;
  if (["bookings", "kitchen"].includes(viewName())) loadBookings();
}

// ---- Dinner details ----
// Unsaved edits are kept per dinner ("new" for an unsaved one), so switching dinners or views never discards them.
const detailDrafts = new Map();
let savingDinner = false;
const draftKey = () => selectedId ?? "new";

function renderDetails() {
  const d = selected(), form = $("#editor"), draft = detailDrafts.get(draftKey());
  $("#edit-error").textContent = $("#edit-ok").textContent = "";
  $("#editor-title").textContent = d ? "Dinner details" : "New dinner";
  $("#summary").hidden = !d;
  if (d) {
    $("#summary").innerHTML = `
      <div><dt>Status</dt><dd>${d.status === "published" ? "Published" : "Draft, not visible to guests"}${past(d) ? " · past" : ""}</dd></div>
      <div><dt>Date</dt><dd>${dubai.date(d.startsAt)}, ${dubai.time(d.startsAt)}</dd></div>
      <div><dt>Capacity</dt><dd>${d.capacity} seats</dd></div>
      <div><dt>Price</dt><dd>${aed(d.priceFils)} per seat</dd></div>
      <div><dt>Exact address</dt><dd>${d.address ? "Added (private)" : "Not added yet. Reminders wait for it."}</dd></div>`;
  }
  const v = draft ?? {
    date: d ? dubai.ymd(d.startsAt) : "", time: d ? dubai.hm(d.startsAt) : "19:30", venue: d?.venue ?? "", address: d?.address ?? "",
    capacity: d?.capacity ?? "", price: d ? String(d.priceFils / 100) : "", arrivalDetails: d?.arrivalDetails ?? "",
  };
  for (const [k, val] of Object.entries(v)) form[k].value = val;
  $("#edit-draft").hidden = !draft;
  $("#publish").hidden = !d;
  $("#publish").textContent = d?.status === "published" ? "Unpublish" : "Publish";
}

$("#editor").addEventListener("input", () => {
  detailDrafts.set(draftKey(), Object.fromEntries(new FormData($("#editor"))));
  $("#edit-draft").hidden = false;
});

$("#editor").addEventListener("submit", (e) => {
  e.preventDefault();
  if (!e.target.reportValidity()) return;
  const body = JSON.stringify(Object.fromEntries(new FormData(e.target)));
  const id = selectedId;
  act(id, () => id
    ? api(`/api/admin/dinners/${id}`, { method: "PUT", body }).then((saved) => [saved, "Saved."])
    : api("/api/admin/dinners", { method: "POST", body }).then((saved) => [saved, "Saved as a draft. Publish it when it’s ready for guests."]));
});

// Publish / unpublish sends the form's current values, so unsaved edits are saved together with the
// status change and the published version is always what the host sees on screen.
$("#publish").onclick = () => {
  const form = $("#editor");
  if (!form.reportValidity()) return;
  const d = selected(), published = d.status !== "published";
  const body = JSON.stringify({ published, dinner: Object.fromEntries(new FormData(form)) });
  act(d.id, () => api(`/api/admin/dinners/${d.id}/publish`, { method: "POST", body })
    .then((saved) => [saved, published ? "Saved and published. Guests can now see this dinner." : "Saved and unpublished. This dinner is now a draft."]));
};

// While Save, Publish or Unpublish is in flight, the editor fields, the dinner selector and New dinner are locked,
// so nothing the host does can be overwritten by the response. The response is applied to the dinner it belongs to
// (no full reload: other dinners, menu drafts and the album are untouched).
async function act(id, request) {
  if (savingDinner) return;
  savingDinner = true;
  $("#edit-error").textContent = "";
  $("#edit-ok").textContent = "Saving…";
  lockDinner(true);
  try {
    const [saved, msg] = await request();
    const i = dinners.findIndex((x) => x.id === saved.id);
    if (i >= 0) dinners[i] = { ...dinners[i], ...saved };
    else dinners.push({ ...saved, menu: [], menuConfirmed: false });
    dinners.sort((a, b) => a.startsAt.localeCompare(b.startsAt));
    detailDrafts.delete(id ?? "new");
    if (!id) { selectedId = saved.id; renderMenu(selected()); }
    else if (selectedId === saved.id) menuLabelNote();
    renderPicker();
    renderDetails();
    $("#edit-ok").textContent = msg;
    if (bookings?.dinnerId === saved.id) { bookings = null; bookingsReq++; } // never show the old capacity again
    if (["bookings", "kitchen"].includes(viewName())) loadBookings();
  } catch (err) {
    $("#edit-ok").textContent = "";
    if (err.status === 401) return start();
    $("#edit-error").textContent = err.message; // the host's edits stay in the form
  } finally {
    savingDinner = false;
    lockDinner(false);
  }
}
function lockDinner(on) {
  for (const s of ["#editor-fields", "#save", "#publish", "#pick", "#new"]) $(s).disabled = on;
  $("#dinner-bar").classList.toggle("is-locked", on);
}

// ---- Bookings and kitchen (Ticket 06) ----
let bookings = null;        // { dinnerId, capacity, confirmedSeats, heldSeats, bookings: [...] } for the selected dinner
let bookingsReq = 0;
const BOOKING = { confirmed: "Confirmed", held: "Held", released: "Released", expired: "Hold expired", cancelled: "Cancelled by guest" };
const PAYMENT = { paid: "Paid", processing: "Processing", awaiting: "Awaiting payment", failed: "Payment failed",
  cancelled: "Cancelled", none: "Not started", refund_needed: "Paid · refund needed", paid_extra_refund: "Paid · extra payment to refund",
  refund_pending: "Refund pending", refunded: "Refunded", refund_failed: "Refund failed" }; // Ticket 08 (simulated until Ziina)
const PAY_TONE = { paid: "ok", processing: "wait", awaiting: "wait", failed: "bad", cancelled: "off", none: "off", refund_needed: "bad", paid_extra_refund: "bad", refund_pending: "wait", refunded: "ok", refund_failed: "bad" };
const BOOK_TONE = { confirmed: "ok", held: "wait", released: "off", expired: "off", cancelled: "off" };

async function loadBookings({ refreshCash = true } = {}) {
  if (refreshCash) loadCash(); // Ticket 11: the Dinner cash section under the bookings list
  const id = selectedId, req = ++bookingsReq;
  if (!id) return drawBookings();
  if (bookings?.dinnerId !== id) { bookings = null; drawBookings("Loading bookings…"); }
  try {
    const data = await api(`/api/admin/dinners/${id}/bookings`);
    if (req !== bookingsReq || id !== selectedId) return; // a newer request or another dinner took over
    bookings = { dinnerId: id, ...data };
    drawBookings();
    if (pendingOpen) openBooking(pendingOpen, true);
  } catch (err) {
    if (req !== bookingsReq) return;
    if (err.status === 401) return start();
    bookings = null;
    drawBookings(null, err.message);
  }
}
$("#bookings-refresh").onclick = $("#kitchen-refresh").onclick = () => loadBookings();
document.addEventListener("click", (e) => { if (e.target.matches("[data-retry-bookings]")) loadBookings(); });

const OTHER_DIET = "Other (add a note)";
const dietCell = (g) => (g.diet === OTHER_DIET ? `<strong>Other:</strong> ${esc(g.notes) || `<span class="muted">no note</span>`}` : esc(g.diet));
const tag = (tone, text) => `<span class="pill pill-${tone}">${esc(text)}</span>`;
const allergyList = (g) => g.allergies.length ? `<span>${g.allergies.map((a) => `<span class="allergen">${esc(a)}</span>`).join(" ")}</span>` : `<span class="muted">None</span>`;

function drawBookings(loading, error) {
  const d = selected();
  let main, kitchen;
  if (!d) {
    main = kitchen = `<p class="fine">Save the new dinner first. Its bookings appear here.</p>`;
  } else if (error) {
    main = kitchen = `<p class="form-error" role="alert">Bookings couldn’t be loaded (${esc(error)}).</p><button type="button" class="btn btn-ghost" data-retry-bookings>Try again</button>`;
  } else if (!bookings) {
    main = kitchen = `<p class="muted" role="status">${loading ?? "Loading bookings…"}</p>`;
  } else {
    main = bookingsHtml(bookings);
    kitchen = kitchenHtml(bookings);
  }
  $("#bookings-body").innerHTML = main;
  $("#kitchen-body").innerHTML = kitchen;
}

// ---- Find a booking by the reference a guest quotes (AB-…), across all dinners ----
let pendingOpen = null;
function openBooking(id, found = false) {
  const el = $(`#b-${id}`);
  if (!el) return;
  pendingOpen = null;
  el.open = true;
  el.classList.toggle("found", found);
  el.scrollIntoView({ block: "start" });
  el.querySelector("summary").focus({ preventScroll: true });
}
$("#find").onsubmit = async (e) => {
  e.preventDefault();
  const ref = e.target.ref.value.trim(), msg = $("#find-msg");
  if (!ref) return e.target.ref.focus();
  msg.textContent = "Looking…";
  try {
    const hits = await api(`/api/admin/bookings?ref=${encodeURIComponent(ref)}`);
    if (!hits.length) { msg.textContent = `No booking has the reference ${ref.toUpperCase()}. Check it with the guest.`; return; }
    const h = hits[0], d = dinners.find((x) => x.id === h.dinnerId);
    msg.textContent = `Found ${h.reference} · ${h.bookerName || "no name yet"} · ${h.status}${d ? ` · ${baseLabel(d)}` : ""}${hits.length > 1 ? ` (${hits.length - 1} more share this reference; ask for the booker’s email)` : ""}`;
    pendingOpen = h.id;
    if (h.dinnerId !== selectedId) { selectedId = h.dinnerId; renderPicker(); renderSelected(); }
    else if (bookings?.dinnerId === selectedId) openBooking(h.id, true);
    else loadBookings();
  } catch (err) {
    if (err.status === 401) return start();
    msg.textContent = err.message;
  }
};

// Jump within Bookings to the list, Dinner cash or Feedback (hash links would change the view).
document.addEventListener("click", (e) => {
  const id = e.target.dataset?.jump;
  if (!id) return;
  e.preventDefault();
  const el = document.getElementById(id);
  if (!el) return;
  el.scrollIntoView({ block: "start" });
  el.focus({ preventScroll: true });
});

function bookingsHtml(b) {
  const full = Math.round((b.confirmedSeats / b.capacity) * 100);
  const attention = b.bookings.filter((x) => x.attention);
  const held = b.remindersOnHold ?? 0, needs = attention.length + held; // Ticket 09: reminders held for a missing venue
  const anyTest = b.bookings.some((x) => x.test);
  const released = b.bookings.reduce((n, x) => n + (x.cancellation?.seatsReleased ?? 0), 0);
  const row = (x) => {
    const name = x.booker.name || "Guest details not entered yet";
    const until = x.booking === "held" ? ` until ${dubai.time(x.holdExpiresAt)}` : "";
    return `<details class="booking${x.attention ? " needs" : ""}" id="b-${x.id}">
      <summary>
        <span class="b-name"><strong>${esc(name)}</strong>${x.test ? ` <span class="test">test</span>` : ""}<small class="b-ref">${x.reference}</small></span>
        <span class="b-seats">${x.seats} ${x.seats === 1 ? "seat" : "seats"}</span>
        <span class="b-state"><span class="b-k">Booking</span>${tag(BOOK_TONE[x.booking], BOOKING[x.booking] + until)}${x.noShow ? ` ${tag("off", "No-show")}` : ""}</span>
        <span class="b-state"><span class="b-k">Payment</span>${tag(PAY_TONE[x.payment], PAYMENT[x.payment])}</span>
        <span class="b-open" aria-hidden="true"></span>
      </summary>
      <div class="b-body">
        ${x.attention ? `<p class="attention-note">${esc(x.attention)}</p>` : ""}
        ${x.cancellation ? `<p class="cancel-note">Cancelled by ${esc(x.booker.name || "the guest")} through Manage Booking on ${dubai.date(x.cancellation.at)} at ${dubai.time(x.cancellation.at)}.
          ${x.cancellation.seatsReleased} ${x.cancellation.seatsReleased === 1 ? "seat" : "seats"} released to sale.
          ${x.cancellation.refund ? `Refund ${aed(x.cancellation.refund.amountFils)}: ${PAYMENT[x.payment].toLowerCase()}${x.cancellation.refund.simulated ? " (simulated, test policy)" : " (Ziina test refund, test policy)"}.`
            : "No refund record was found for this cancellation."}</p>` : ""}
        <p class="fine">Reference <strong>${x.reference}</strong> · booked by ${esc(x.booker.name || "—")} · ${esc(x.booker.email || "no email yet")} · ${esc(x.booker.phone || "no phone yet")}</p>
        ${noShowHtml(x)}${x.feedback ? feedbackItem(x) : x.feedbackEmail ? `<p class="fine">Feedback email ${FEEDBACK_EMAIL[x.feedbackEmail]}; no response yet.</p>` : ""}
        ${x.guests.length ? `<table class="guests">
          <thead><tr><th scope="col">Seat</th><th scope="col">Guest</th><th scope="col">Allergies</th><th scope="col">Dietary preference</th><th scope="col">Notes</th></tr></thead>
          <tbody>${x.guests.map((g) => `<tr>
            <td data-l="Seat">${g.seat}</td><td data-l="Guest"><strong>${esc(g.name)}</strong></td>
            <td data-l="Allergies">${allergyList(g)}</td><td data-l="Diet">${dietCell(g)}</td>
            <td data-l="Notes">${esc(g.notes) || `<span class="muted">—</span>`}</td></tr>`).join("")}</tbody>
        </table>` : `<p class="fine">Guest names, allergies and dietary preferences arrive when the booker completes the guest details.</p>`}
      </div>
    </details>`;
  };
  // Active bookings first; cancelled ones in their own group so they can't be mistaken for guests who are coming.
  const active = b.bookings.filter((x) => x.booking !== "cancelled"), gone = b.bookings.filter((x) => x.booking === "cancelled");
  const cols = `<div class="b-cols" aria-hidden="true"><span>Booked by</span><span>Seats</span><span>Booking</span><span>Payment</span><span></span></div>`;
  return `
    <div class="stats">
      <div class="stat"><p class="stat-k">Confirmed seats</p><p class="stat-v"><strong>${b.confirmedSeats}</strong> of ${b.capacity}</p>
        <div class="meter" aria-hidden="true"><span style="width:${Math.min(full, 100)}%"></span></div>
        <p class="fine">${full}% full${b.heldSeats ? ` · ${b.heldSeats} more ${b.heldSeats === 1 ? "seat" : "seats"} on hold` : ""} · ${Math.max(b.capacity - b.confirmedSeats - b.heldSeats, 0)} open</p>
        ${released ? `<p class="fine">Cancellations have released ${released} ${released === 1 ? "seat" : "seats"} on this dinner in total, counting seats that were resold and cancelled again.</p>` : ""}</div>
      <div class="stat${needs ? " stat-alert" : ""}"><p class="stat-k">Needs attention</p><p class="stat-v"><strong>${needs}</strong> ${needs === 1 ? "booking" : "bookings"}</p>
        <p class="fine">${needs ? "Listed below" : "Nothing needs you right now"}</p></div>
    </div>
    ${needs ? `<div class="attention" role="region" aria-label="Needs attention"><h2 class="label">Needs attention</h2><ul>${held ? `<li><strong>Reminders on hold</strong>:
        ${held} ${held === 1 ? "booking is" : "bookings are"} due the 24-hour reminder, but this dinner has no exact address. Add the address and the
        ${held === 1 ? "reminder goes" : "reminders go"} out on the next scheduled run. <a href="#details">Dinner details</a></li>` : ""}${attention.map((x) =>
      `<li><strong>${esc(x.booker.name || "A booking")}</strong>, ${x.seats} ${x.seats === 1 ? "seat" : "seats"}: ${esc(x.attention)} <a href="#b-${x.id}" data-open="${x.id}">Open booking</a></li>`).join("")}</ul></div>` : ""}
    <p class="jump">Jump to <a href="#b-list" data-jump="b-list">Bookings</a> · <a href="#cash-h" data-jump="cash-h">Dinner cash</a> · <a href="#fb-h" data-jump="fb-h">Feedback</a></p>
    <div class="list-head"><h2 class="label" id="b-list" tabindex="-1">Bookings <span class="count">${active.length}</span></h2>
      ${anyTest ? `<p class="fine">Payments marked “test” are Ziina test-mode payments or development fixtures; no money moves. Refunds follow a test cancellation policy and are made in Ziina test mode or simulated. Live payments need the owner’s approval after Ticket 13.</p>` : ""}</div>
    ${active.length ? cols + active.map(row).join("") : `<p class="fine">No active bookings. Confirmed bookings and live holds appear here.</p>`}
    ${gone.length ? `<h2 class="label b-gone-h">Cancelled <span class="count">${gone.length}</span></h2><div class="b-gone">${gone.map(row).join("")}</div>` : ""}
    ${feedbackSection(b)}`;
}

// ---------- Dinner cash (Ticket 11) ----------
// Below the bookings list: captured sales, completed refunds, expenses and the balance, all computed by the server from
// Neon. The host adds, corrects and removes expense lines here; every save answers with the fresh summary.
// Ordering: refreshes and saves can answer out of order. Each summary carries cashVersion (bumped by every expense
// write), and each request a start number, so a summary older than the one shown (lower version, or the same version
// from an earlier request) is ignored. Unsaved edits live in `cashDrafts` per row, so a redraw after another row's save
// keeps them.
let cash = null, cashSeq = 0, cashShownSeq = 0;
const cashDrafts = new Map(); // "<dinner>/<expense id or new>" → { description, amount, error, key (new only) }
const cashSaving = new Set(); // the same keys, while their save is in flight
const cashKey = (eid) => `${selectedId}/${eid ?? "new"}`;

function applyCash(dinnerId, data, seq) {
  if (dinnerId !== selectedId) return;
  const shown = cash?.dinnerId === dinnerId ? cash : null;
  if (shown && (data.cashVersion < shown.cashVersion || (data.cashVersion === shown.cashVersion && seq < cashShownSeq))) return;
  cash = { dinnerId, ...data };
  cashShownSeq = seq;
  drawCash();
}

async function loadCash() {
  const id = selectedId, seq = ++cashSeq;
  if (!id) { cash = null; return drawCash(); }
  if (cash?.dinnerId !== id) { cash = null; drawCash("Loading dinner cash…"); }
  try {
    applyCash(id, await api(`/api/admin/dinners/${id}/cash`), seq);
  } catch (err) {
    if (id !== selectedId || cash?.dinnerId === id) return; // keep the summary already shown
    if (err.status === 401) return start();
    drawCash(null, err.message);
  }
}

// Whole dirhams, or always two decimals (AED 1,650.50) when there are fils.
const cashAed = (fils) => "AED " + (fils / 100).toLocaleString("en-AE", { minimumFractionDigits: fils % 100 ? 2 : 0, maximumFractionDigits: 2 });
const money = (fils) => (fils < 0 ? `−${cashAed(-fils)}` : cashAed(fils || 0)); // || 0: no "AED -0" for an empty total
const count = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const aedInput = (fils) => (fils % 100 ? (fils / 100).toFixed(2) : String(fils / 100));

function drawCash(loading, error) {
  const el = $("#cash-body");
  // Keep the caret where the host is typing: the redraw replaces the inputs.
  const a = document.activeElement, af = a?.closest?.("#cash-body form");
  const focus = af && a.name ? { eid: af.dataset.expense, name: a.name, start: a.selectionStart, end: a.selectionEnd } : null;
  if (!selected()) { el.innerHTML = ""; return; }
  if (error) {
    el.innerHTML = `<h2 class="label">Dinner cash</h2><p class="form-error" role="alert">Dinner cash couldn’t be loaded (${esc(error)}).</p>
      <button type="button" class="btn btn-ghost" data-retry-cash>Try again</button>`;
    return;
  }
  if (!cash) { el.innerHTML = `<h2 class="label">Dinner cash</h2><p class="muted" role="status">${loading ?? "Loading dinner cash…"}</p>`; return; }
  const c = cash, l = c.live, t = c.test;
  const booked = c.bookedPrices.filter((p) => p.unitPriceFils !== c.priceFils);
  const notDeducted = [
    l.refunds.pending.count && `${money(l.refunds.pending.fils)} in ${count(l.refunds.pending.count, "pending refund", "pending refunds")}`,
    l.refunds.failed.count && `${money(l.refunds.failed.fils)} in ${count(l.refunds.failed.count, "failed refund", "failed refunds")}`,
    l.owedBack.count && `${money(l.owedBack.fils)} in ${count(l.owedBack.count, "extra payment", "extra payments")} still to refund`,
  ].filter(Boolean);
  const testRefunds = ["completed", "pending", "failed"].filter((s) => t.refunds[s].count)
    .map((s) => `${money(t.refunds[s].fils)} ${s}`).join(", ");
  const testLine = t.payments || testRefunds
    ? `<p class="fine cash-test">Not counted (test activity): ${money(t.capturedFils)} in ${count(t.payments, "test payment", "test payments")}${testRefunds ? `; test or simulated refunds: ${testRefunds}` : ""}.</p>` : "";
  // Drafts of rows that no longer exist (removed elsewhere) are dropped.
  for (const k of cashDrafts.keys()) {
    const [dn, eid] = k.split("/");
    if (dn === c.dinnerId && eid !== "new" && !cashSaving.has(k) && !c.expenses.some((e) => e.id === eid)) cashDrafts.delete(k);
  }
  const row = (eid, saved) => {
    const k = cashKey(eid), d = cashDrafts.get(k) ?? {}, busy = cashSaving.has(k);
    const desc = d.description ?? saved?.description ?? "", amt = d.amount ?? (saved ? aedInput(saved.amountFils) : "");
    const dirty = saved && (desc !== saved.description || amt !== aedInput(saved.amountFils));
    return { desc, amt, busy, dirty, error: d.error ?? "" };
  };
  const line = (e) => {
    const r = row(e.id, e);
    return `<form class="cash-line${r.dirty ? " is-dirty" : ""}" data-expense="${e.id}" novalidate${r.busy ? ' aria-busy="true"' : ""}>
      <label class="field"><span class="visually-hidden">Description</span><input name="description" value="${esc(r.desc)}" maxlength="120" required></label>
      <label class="field cash-amt"><span class="visually-hidden">Amount (AED)</span><input name="amount" value="${esc(r.amt)}" inputmode="decimal" required></label>
      <button class="link"${r.busy ? " disabled" : ""}>${r.busy ? "Saving…" : "Save"}</button><button type="button" class="link" data-remove="${e.id}"${r.busy ? " disabled" : ""}>Remove</button>
      <p class="form-error" role="alert">${esc(r.error)}</p>${r.dirty && !r.error ? `<p class="fine cash-unsaved">Not saved yet: was ${esc(e.description)}, ${money(e.amountFils)}</p>` : ""}</form>`;
  };
  const n = row(undefined);
  el.innerHTML = `
    <div class="list-head"><h2 class="label" id="cash-h" tabindex="-1">Dinner cash</h2>
      <p class="fine">A dinner summary from recorded payments, refunds and your expenses. It is not a Ziina payout: Ziina fees and payout timing aren’t included.</p></div>
    <dl class="cash-sum" aria-labelledby="cash-h">
      <div><dt>Price per seat</dt><dd>${money(c.priceFils)}${booked.length ? `<small>Booked at ${booked.map((p) => `${money(p.unitPriceFils)} (${count(p.seats, "seat", "seats")})`).join(", ")}</small>` : ""}</dd></div>
      <div><dt>Captured sales</dt><dd>${money(l.capturedFils)}<small>${count(l.payments, "payment", "payments")}</small></dd></div>
      <div><dt>Completed refunds</dt><dd>${money(-l.refunds.completed.fils)}<small>${count(l.refunds.completed.count, "refund", "refunds")}</small></dd></div>
      <div><dt>Expenses</dt><dd>${money(-l.expensesFils)}<small>${count(c.expenses.length, "line", "lines")}</small></dd></div>
      <div class="cash-total"><dt>Dinner balance</dt><dd>${money(l.balanceFils)}</dd></div>
    </dl>
    ${notDeducted.length ? `<p class="cash-note">Not deducted yet: ${notDeducted.join("; ")}. Only completed refunds are deducted.</p>` : ""}
    ${testLine}
    <h3 class="label cash-sub">Expenses</h3>
    ${c.expenses.length ? c.expenses.map(line).join("") : `<p class="fine">No expenses recorded for this dinner yet.</p>`}
    <form class="cash-line cash-add" id="cash-add" novalidate>
      <label class="field">New expense<input name="description" value="${esc(n.desc)}" maxlength="120" placeholder="e.g. Produce, Al Aweer market" required></label>
      <label class="field cash-amt">AED<input name="amount" value="${esc(n.amt)}" inputmode="decimal" placeholder="0.00" required></label>
      <button class="btn btn-ghost"${n.busy ? " disabled" : ""}>${n.busy ? "Adding…" : "Add expense"}</button>
      <p class="form-error" role="alert">${esc(n.error)}</p></form>`;
  if (focus) {
    const form = focus.eid ? el.querySelector(`form[data-expense="${focus.eid}"]`) : $("#cash-add");
    const input = form?.elements[focus.name];
    if (input) { input.focus({ preventScroll: true }); try { input.setSelectionRange(focus.start, focus.end); } catch {} }
  }
}

async function cashSave(eid, request, okMsg) {
  const key = cashKey(eid), id = selectedId, seq = ++cashSeq;
  const sent = { ...(cashDrafts.get(key) ?? {}) };
  if (sent.error) sent.error = "";
  cashSaving.add(key);
  if (cashDrafts.has(key)) cashDrafts.set(key, { ...cashDrafts.get(key), error: "" });
  drawCash();
  try {
    const data = await request(sent);
    // Saved: forget the draft unless the host kept typing in that row while it saved.
    const now = cashDrafts.get(key);
    if (!now || (now.description === sent.description && now.amount === sent.amount)) cashDrafts.delete(key);
    else if (eid === undefined) delete now.key; // The submitted expense is saved. The newer draft is a separate add.
    cashSaving.delete(key);
    applyCash(id, data, seq);
    if (cash?.dinnerId === id) drawCash();
  } catch (e) {
    cashSaving.delete(key);
    if (e.status === 401) return start();
    const lost = !e.status; // no answer: the save may or may not have happened
    const d = cashDrafts.get(key) ?? sent;
    let error = lost ? (eid === undefined
      ? "The connection dropped before the answer came back. The expense may already be added. Add again: it won’t be added twice."
      : "The connection dropped before the answer came back. Try again.") : e.message;
    if (e.status === 409 && eid === undefined) {
      delete d.key;
      error = "Check the expense list for your earlier entry. Edit it there if needed. Add expense will create a new line.";
      loadCash();
    }
    if (e.status === 404 && eid !== undefined) { cashDrafts.delete(key); error = ""; loadCash(); } // removed elsewhere
    if (error) cashDrafts.set(key, { ...d, error });
    drawCash();
  }
}
// Typing in any expense row (or the add form) keeps a draft for it.
document.addEventListener("input", (e) => {
  const form = e.target.closest("#cash-body form");
  if (!form) return;
  const key = cashKey(form.dataset.expense), d = cashDrafts.get(key) ?? {};
  cashDrafts.set(key, { ...d, description: form.description.value, amount: form.amount.value });
  form.classList.add("is-dirty");
});
document.addEventListener("submit", (e) => {
  const form = e.target.closest("#cash-body form");
  if (!form) return;
  e.preventDefault();
  const eid = form.dataset.expense, key = cashKey(eid), base = `/api/admin/dinners/${selectedId}/expenses`;
  const d = cashDrafts.get(key) ?? {};
  // A new Add gets a new id; a retry of the same submission (no success yet) reuses it.
  const id = eid ? undefined : d.key ?? crypto.randomUUID();
  cashDrafts.set(key, { ...d, description: form.description.value, amount: form.amount.value, ...(id ? { key: id } : {}) });
  cashSave(eid, (s) => api(eid ? `${base}/${eid}` : base,
    { method: eid ? "PUT" : "POST", body: JSON.stringify({ description: s.description, amount: s.amount, ...(id ? { id } : {}) }) }));
});
document.addEventListener("click", (e) => {
  if (e.target.matches("[data-retry-cash]")) return loadCash();
  const eid = e.target.dataset?.remove;
  if (!eid || !e.target.closest("#cash-body")) return;
  const form = e.target.closest("form");
  if (!confirm(`Remove “${form.description.value}” from this dinner’s expenses?`)) return;
  cashSave(eid, () => api(`/api/admin/dinners/${selectedId}/expenses/${eid}`, { method: "DELETE" }));
});

// ---------- Feedback and no-shows (Ticket 10) ----------
const FEEDBACK_EMAIL = { sending: "is being sent", sent: "sent", failed: "could not be confirmed (see Resend)" };
const stars = (n) => `<span class="fb-rating" aria-label="${n} of 5">${"★".repeat(n)}<span aria-hidden="true">${"★".repeat(5 - n)}</span></span>`;
function feedbackItem(x, withName = false) {
  const f = x.feedback;
  return `<div class="fb-item">
    <p class="fb-head">${withName ? `<strong>${esc(x.booker.name || "A booking")}</strong> · ` : "<strong>Feedback</strong> · "}${stars(f.rating)} ${f.rating} of 5
      · ${f.quoteOk ? tag("ok", "May be quoted") : tag("off", "Not for quoting")} <span class="fine">${dubai.date(f.at)}</span></p>
    ${f.stoodOut ? `<p><span class="fb-k">Stood out</span> ${esc(f.stoodOut)}</p>` : ""}
    ${f.improve ? `<p><span class="fb-k">Could improve</span> ${esc(f.improve)}</p>` : ""}
  </div>`;
}
function noShowHtml(x) {
  if (!x.canMarkNoShow) return "";
  return `<p class="noshow"><button type="button" class="link" data-noshow="${x.id}" data-mark="${!x.noShow}">${x.noShow ? "Undo no-show" : "Mark as no-show"}</button>
    <span class="fine">${x.noShow ? "Nobody from this booking came, so no feedback email is sent." : "Only if nobody from this booking came. It stops the feedback email; booking, payment and seats stay as they are."}</span></p>`;
}
function feedbackSection(b) {
  const got = b.bookings.filter((x) => x.feedback);
  const sent = b.bookings.filter((x) => x.feedbackEmail === "sent").length;
  const noShows = b.bookings.filter((x) => x.noShow).length;
  const avg = got.length ? (got.reduce((n, x) => n + x.feedback.rating, 0) / got.length).toFixed(1) : null;
  const quotable = got.filter((x) => x.feedback.quoteOk).length;
  return `<section class="fb" aria-labelledby="fb-h">
    <div class="list-head"><h2 class="label" id="fb-h" tabindex="-1">Feedback <span class="count">${got.length}</span></h2>
      <p class="fine">${[sent && `${sent} ${sent === 1 ? "survey email" : "survey emails"} sent`, avg && `average ${avg} of 5`,
        got.length && `${quotable} may be quoted`, noShows && `${noShows} ${noShows === 1 ? "no-show" : "no-shows"} (no email)`].filter(Boolean).join(" · ")}</p></div>
    ${got.length ? got.map((x) => feedbackItem(x, true)).join("") : `<p class="fine">No responses yet. Survey emails go to each booker the morning after dinner; responses appear here.</p>`}
  </section>`;
}
document.addEventListener("click", async (e) => {
  const id = e.target.dataset?.noshow;
  if (!id) return;
  const mark = e.target.dataset.mark === "true", dinnerId = selectedId;
  if (mark && !confirm("Mark this whole booking as a no-show? Only do this if nobody from the group came. It stops the feedback email and changes nothing else.")) return;
  e.target.disabled = true;
  try {
    await api(`/api/admin/dinners/${dinnerId}/bookings/${id}/no-show`, { method: "POST", body: JSON.stringify({ noShow: mark }) });
    if (dinnerId !== selectedId) return;
    // Read after the write so an older refresh or another no-show response cannot restore stale rows.
    await loadBookings({ refreshCash: false });
    if (dinnerId !== selectedId) return;
    const el = $(`#b-${id}`);
    if (el) { el.open = true; el.querySelector("[data-noshow]")?.focus(); }
  } catch (err) {
    if (err.status === 401) return start();
    e.target.disabled = false;
    e.target.insertAdjacentHTML("afterend", ` <span class="form-error" role="alert">${esc(err.message)}</span>`);
  }
});

// Open a booking from the attention list without leaving the view (hash links would change the view).
document.addEventListener("click", (e) => {
  const id = e.target.dataset?.open;
  if (!id) return;
  e.preventDefault();
  const el = $(`#b-${id}`);
  el.open = true;
  el.scrollIntoView({ block: "start" });
  el.querySelector("summary").focus({ preventScroll: true });
});

function kitchenHtml(b) {
  const confirmed = b.bookings.filter((x) => x.booking === "confirmed");
  const guests = confirmed.flatMap((x) => x.guests.map((g) => ({ ...g, booker: x.booker.name })));
  const seats = confirmed.reduce((n, x) => n + x.seats, 0);
  const tally = (list) => Object.entries(list.reduce((m, k) => (m[k] = (m[k] ?? 0) + 1, m), {})).sort((a, c) => c[1] - a[1]);
  const allergies = tally(guests.flatMap((g) => g.allergies));
  const diets = tally(guests.map((g) => (g.diet === OTHER_DIET ? "Other (see notes)" : g.diet)).filter((x) => x !== "No restriction"));
  const chips = (t, empty) => t.length ? t.map(([k, n]) => `<li><strong>${n}</strong> ${esc(k)}</li>`).join("") : `<li class="muted">${empty}</li>`;
  return `
    <div class="stats stats-3">
      <div class="stat"><p class="stat-k">Covers</p><p class="stat-v"><strong>${seats}</strong> confirmed</p>
        <p class="fine">${b.heldSeats ? `${b.heldSeats} more on hold, not included until paid` : "No seats on hold"}</p></div>
      <div class="stat"><p class="stat-k">Allergies</p><ul class="tally">${chips(allergies, "None declared")}</ul></div>
      <div class="stat"><p class="stat-k">Dietary preferences</p><ul class="tally">${chips(diets, "No restrictions")}</ul></div>
    </div>
    ${guests.length < seats ? `<p class="fine">${seats - guests.length} confirmed ${seats - guests.length === 1 ? "seat has" : "seats have"} no guest details.</p>` : ""}
    ${guests.length ? `<table class="guests kitchen">
      <thead><tr><th scope="col">Guest</th><th scope="col">Allergies</th><th scope="col">Dietary preference</th><th scope="col">Notes</th><th scope="col">Booked by</th></tr></thead>
      <tbody>${guests.map((g) => `<tr class="${g.allergies.length ? "has-allergy" : ""}">
        <td data-l="Guest"><strong>${esc(g.name)}</strong></td><td data-l="Allergies">${allergyList(g)}</td>
        <td data-l="Diet">${dietCell(g)}</td><td data-l="Notes">${esc(g.notes) || `<span class="muted">—</span>`}</td>
        <td data-l="Booked by">${esc(g.booker)}</td></tr>`).join("")}</tbody>
    </table>` : `<p class="fine">No confirmed guests yet.</p>`}`;
}

// ---- Menu (Ticket 05): rows and the confirmed flag for the selected dinner, saved together ----
let menuDraft = { dinnerId: null, items: [], confirmed: false };
const menuDrafts = new Map();      // dinner id → draft: unsaved dishes survive switching dinners or views
const menuSaving = new Set();      // dinner ids whose menu save is in flight; each dinner saves independently
const menuNotes = new Map();       // dinner id → { ok, error }: feedback stays with the dinner it belongs to

function renderMenu(d) {
  $("#menu-form").hidden = !d;
  $("#menu-none").hidden = !!d;
  if (!d) return;
  if (!menuDrafts.has(d.id)) menuDrafts.set(d.id, { dinnerId: d.id, items: d.menu.map((m) => ({ ...m })), confirmed: d.menuConfirmed });
  menuDraft = menuDrafts.get(d.id);
  drawMenuRows();
}

function menuLabelNote() {
  const d = dinners.find((x) => x.id === menuDraft.dinnerId);
  $("#menu-for").textContent = `For ${dubai.date(d.startsAt)}. The homepage shows it as “${menuDraft.confirmed ? "The menu" : "Sample menu"}”${d.status === "published" ? "" : " once the dinner is published"}.`;
}

function drawMenuRows() {
  const n = menuDraft.items.length;
  $("#menu-rows").innerHTML = menuDraft.items.map((m, i) => `<li data-i="${i}">
      <div class="row-head"><strong>Dish ${i + 1}</strong>
        <span class="row-tools">
          <button type="button" class="link" data-act="up" ${i === 0 ? "disabled" : ""} aria-label="Move dish ${i + 1} up">Up</button>
          <button type="button" class="link" data-act="down" ${i === n - 1 ? "disabled" : ""} aria-label="Move dish ${i + 1} down">Down</button>
          <button type="button" class="link" data-act="remove" aria-label="Remove dish ${i + 1}">Remove</button>
        </span></div>
      <div class="row2">
        <label class="field">Course <span class="opt">optional</span><input data-k="course" maxlength="40" value="${esc(m.course)}" placeholder="To share"></label>
        <label class="field">Dish<input data-k="name" maxlength="120" required value="${esc(m.name)}"></label>
      </div>
      <label class="field">Description <span class="opt">optional</span><input data-k="description" maxlength="300" value="${esc(m.description)}"></label>
    </li>`).join("");
  $("#menu-empty").hidden = n > 0;
  $("#menu-confirmed").checked = menuDraft.confirmed;
  $("#menu-add").disabled = n >= 20;
  // Locked only while this dinner's own save is in flight; switching to another dinner gives an editable form.
  const saving = menuSaving.has(menuDraft.dinnerId);
  $("#menu-fields").disabled = $("#menu-save").disabled = saving;
  const note = menuNotes.get(menuDraft.dinnerId) ?? {};
  $("#menu-ok").textContent = saving ? "Saving…" : note.ok ?? "";
  $("#menu-error").textContent = saving ? "" : note.error ?? "";
  menuLabelNote();
}

$("#menu-rows").addEventListener("input", (e) => {
  const li = e.target.closest("li"), k = e.target.dataset.k;
  if (li && k) menuDraft.items[+li.dataset.i][k] = e.target.value;
});
$("#menu-rows").addEventListener("click", (e) => {
  const act = e.target.dataset.act, li = e.target.closest("li");
  if (!act || !li) return;
  const i = +li.dataset.i, items = menuDraft.items;
  if (act === "remove") items.splice(i, 1);
  else { const j = act === "up" ? i - 1 : i + 1; [items[i], items[j]] = [items[j], items[i]]; }
  drawMenuRows();
  // Keep keyboard focus with the moved row, on the row that took the removed one's place, or on Add a dish.
  if (!items.length) return $("#menu-add").focus();
  const target = act === "remove" ? Math.min(i, items.length - 1) : act === "up" ? i - 1 : i + 1;
  $(`#menu-rows li[data-i="${target}"] [data-act="${act}"]:not(:disabled), #menu-rows li[data-i="${target}"] input`)?.focus();
});
$("#menu-add").onclick = () => {
  menuDraft.items.push({ course: "", name: "", description: "" });
  drawMenuRows();
  $(`#menu-rows li:last-child [data-k="name"]`).focus();
};
$("#menu-confirmed").onchange = (e) => { menuDraft.confirmed = e.target.checked; menuLabelNote(); };

$("#menu-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const id = menuDraft.dinnerId;
  if (!e.target.reportValidity() || menuSaving.has(id)) return;
  const body = JSON.stringify({ confirmed: menuDraft.confirmed, items: menuDraft.items });
  menuSaving.add(id);
  menuNotes.delete(id);
  drawMenuRows();
  try {
    const saved = await api(`/api/admin/dinners/${id}/menu`, { method: "PUT", body });
    const d = dinners.find((x) => x.id === id);
    Object.assign(d, { menu: saved.menu, menuConfirmed: saved.menuConfirmed });
    menuNotes.set(id, { ok: saved.menu.length
      ? `Menu saved: ${saved.menu.length} ${saved.menu.length === 1 ? "dish" : "dishes"}${saved.menuConfirmed ? ", confirmed" : ", shown as a sample"}.`
      : "Menu saved with no dishes." });
    menuSaving.delete(id);
    menuDrafts.delete(id); // the saved menu becomes the starting point
    if (selectedId === id) renderMenu(d); // only the dinner the save belongs to shows its result
  } catch (err) {
    menuSaving.delete(id);
    if (err.status === 401) return start();
    menuNotes.set(id, { error: err.message });
    if (selectedId === id) drawMenuRows(); // keep the host's unsaved rows
  }
});

// ---- Photo album (Ticket 05) ----
// The public sees the first `publicLimit` eligible photos in album order: published, and with permission when the
// photo shows guests or team members. Permission is per photo and also covers the fixed homepage photos.
let album = null;            // { version, library, fixed, publicLimit, max }
let albumDraft = [], permDraft = {};
const libFor = (file) => album.library.find((l) => l.file === file);
const thumb = (file) => `${libFor(file).path}-480.webp`; // photos with people load through the host's private preview

async function loadAlbum() {
  $("#album-load").hidden = true;
  $("#album-form").hidden = false;
  try {
    applyAlbum(await api("/api/admin/album"));
  } catch (err) {
    if (err.status === 401) return start();
    $("#album-form").hidden = true;
    $("#album-load").hidden = false;
    $("#album-load-msg").textContent = `The photo album couldn’t be loaded (${err.message}). Dinner editing still works.`;
  }
}
$("#album-retry").onclick = loadAlbum;

function applyAlbum(state) {
  album = state;
  albumDraft = state.album.map((p) => ({ ...p }));
  permDraft = { ...state.permissions };
  drawAlbum();
}

function albumStatuses() {
  let shown = 0;
  return albumDraft.map((p) => {
    const people = libFor(p.file).showsPeople;
    if (!p.published) return ["is-hidden", "Hidden: not published"];
    if (people && !permDraft[p.file]) return ["is-hidden", "Hidden: guest or team permission not confirmed"];
    shown++;
    return shown <= album.publicLimit
      ? ["is-public", `Shown on the homepage (${shown} of ${album.publicLimit})`]
      : ["is-over", `Eligible, but not shown: only the first ${album.publicLimit} eligible photos appear`];
  });
}

function drawAlbum() {
  const n = albumDraft.length, statuses = albumStatuses();
  $("#album-rows").innerHTML = albumDraft.map((p, i) => {
    const [cls, text] = statuses[i], people = libFor(p.file).showsPeople;
    return `<li data-i="${i}" class="album-row">
      <img src="${thumb(p.file)}" alt="">
      <div>
        <div class="row-head"><strong>Photo ${i + 1} · ${p.file.toUpperCase()}</strong>
          <span class="row-tools">
            <button type="button" class="link" data-act="up" ${i === 0 ? "disabled" : ""} aria-label="Move photo ${i + 1} up">Up</button>
            <button type="button" class="link" data-act="down" ${i === n - 1 ? "disabled" : ""} aria-label="Move photo ${i + 1} down">Down</button>
            <button type="button" class="link" data-act="remove" aria-label="Remove photo ${i + 1} from the album">Remove</button>
          </span></div>
        <p class="album-status ${cls}">${text}</p>
        <label class="field">Caption <span class="opt">shown on the photo</span><input data-k="caption" maxlength="80" value="${esc(p.caption)}"></label>
        <label class="field">Description for screen readers<input data-k="alt" maxlength="200" required value="${esc(p.alt)}"></label>
        <label class="check"><input type="checkbox" data-k="published" ${p.published ? "checked" : ""}> Published</label>
        ${people ? `<p class="fine">Shows guests or team members.</p>
        <label class="check"><input type="checkbox" data-perm="${p.file}" ${permDraft[p.file] ? "checked" : ""}> Their permission to publish is confirmed</label>` : ""}
      </div>
    </li>`;
  }).join("") || `<li class="fine">The album is empty. “The evening” is hidden on the homepage until a photo is eligible.</li>`;

  // Fixed homepage photos that show guests: original while approved, substitute otherwise.
  $("#fixed-rows").innerHTML = Object.values(album.fixed).map((s) => `<li class="album-row">
      <img src="${thumb(permDraft[s.file] ? s.file : s.substitute)}" alt="">
      <div>
        <div class="row-head"><strong>${esc(s.label)} · ${s.file.toUpperCase()}</strong></div>
        <p class="album-status ${permDraft[s.file] ? "is-public" : "is-hidden"}">${permDraft[s.file] ? "Shown on the homepage" : `Showing the substitute ${s.substitute.toUpperCase()} until permission is confirmed`}</p>
        <label class="check"><input type="checkbox" data-perm="${s.file}" ${permDraft[s.file] ? "checked" : ""}> Permission from the guests in ${s.file.toUpperCase()} is confirmed</label>
      </div>
    </li>`).join("");

  const used = new Set(albumDraft.map((p) => p.file));
  $("#library").innerHTML = album.library.filter((l) => !used.has(l.file)).map((l) => `<li>
      <button type="button" data-file="${l.file}" ${n >= album.max ? "disabled" : ""}><img src="${l.path}-480.webp" alt=""><span>Add ${l.file.toUpperCase()}${l.showsPeople ? " · people" : ""}</span></button>
    </li>`).join("") || `<li class="fine">Every supplied photo is in the album.</li>`;
}

// One handler for album rows and fixed photos: text inputs, Published and permission checkboxes.
$("#album-fields").addEventListener("input", (e) => {
  const perm = e.target.dataset.perm;
  if (perm) { permDraft[perm] = e.target.checked; drawAlbum(); return $(`[data-perm="${perm}"]`)?.focus(); }
  const li = e.target.closest("#album-rows li[data-i]"), k = e.target.dataset.k;
  if (!li || !k) return;
  albumDraft[+li.dataset.i][k] = e.target.type === "checkbox" ? e.target.checked : e.target.value;
  if (e.target.type === "checkbox") { drawAlbum(); $(`#album-rows li[data-i="${li.dataset.i}"] [data-k="${k}"]`).focus(); }
});
$("#album-rows").addEventListener("click", (e) => {
  const act = e.target.dataset.act, li = e.target.closest("li[data-i]");
  if (!act || !li) return;
  const i = +li.dataset.i;
  if (act === "remove") albumDraft.splice(i, 1);
  else { const j = act === "up" ? i - 1 : i + 1; [albumDraft[i], albumDraft[j]] = [albumDraft[j], albumDraft[i]]; }
  drawAlbum();
  if (!albumDraft.length) return $("#library button:not(:disabled)")?.focus(); // nothing left in the album
  const target = act === "remove" ? Math.min(i, albumDraft.length - 1) : act === "up" ? i - 1 : i + 1;
  $(`#album-rows li[data-i="${target}"] [data-act="${act}"]:not(:disabled), #album-rows li[data-i="${target}"] input`)?.focus();
});
$("#library").addEventListener("click", (e) => {
  const file = e.target.closest("button[data-file]")?.dataset.file;
  if (!file) return;
  albumDraft.push({ file, caption: "", alt: libFor(file).alt, published: false });
  drawAlbum();
  $(`#album-rows li:last-child [data-k="caption"]`).focus();
});

$("#album-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!e.target.reportValidity()) return;
  const body = JSON.stringify({ version: album.version, photos: albumDraft, permissions: permDraft });
  $("#album-error").textContent = $("#album-ok").textContent = "";
  $("#album-reload").hidden = true;
  $("#album-fields").disabled = $("#album-save").disabled = true;
  try {
    applyAlbum(await api("/api/admin/album", { method: "PUT", body }));
    const shown = albumStatuses().filter(([c]) => c === "is-public").length;
    $("#album-ok").textContent = `Album saved. ${shown} of ${albumDraft.length} ${albumDraft.length === 1 ? "photo is" : "photos are"} shown on the homepage.`;
  } catch (err) {
    if (err.status === 401) return start();
    $("#album-error").textContent = err.message;
    $("#album-reload").hidden = err.status !== 409; // stale copy: offer the latest version; the host's edits stay until then
  } finally {
    $("#album-fields").disabled = $("#album-save").disabled = false;
  }
});
$("#album-reload").onclick = async () => { $("#album-error").textContent = ""; $("#album-reload").hidden = true; await loadAlbum(); $("#album-rows input, #library button")?.focus(); };

start();
