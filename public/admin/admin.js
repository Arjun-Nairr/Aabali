// Host dashboard. Auth goes through /api/auth/* (proxied to Neon Auth); dinners, bookings, cash, menus and the album
// through /api/admin/*. Views are hash routes (#bookings, #kitchen, #cash, #feedback, #details, #menu, #album); the
// selected dinner is shared by every dinner view. Each view loads only its own data when it opens: Bookings, Kitchen
// and Feedback share the dinner's bookings, Dinner cash loads the cash summary, the album loads on its first visit
// (guest photos on every visit).
const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const esc = (v) => String(v ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
let dinners = [];
// null = new, unsaved dinner. Remembered for this tab, so a reload or a view link keeps the same dinner.
let selectedId = (() => { try { return sessionStorage.getItem("aabali.admin.dinner"); } catch { return null; } })();
const remember = () => { try { selectedId ? sessionStorage.setItem("aabali.admin.dinner", selectedId) : sessionStorage.removeItem("aabali.admin.dinner"); } catch {} };
let selectionVersion = 0; // bumped on every dinner change, so a late answer can tell the host has moved on
let signUp = false;
let preview = false;      // public preview: payments, refunds and scheduled emails are off (GET /api/config)

async function api(path, opts = {}) {
  const r = await fetch(path, { ...opts, headers: { "content-type": "application/json", ...opts.headers } });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(body?.error || body?.message || `Request failed (${r.status})`), { status: r.status });
  return body;
}

function show(id) {
  $("#gate").hidden = id === "dash";
  $("#dash").hidden = id !== "dash";
  for (const s of ["loading", "signin", "denied", "failed"]) $(`#${s}`).hidden = s !== id;
  if (id === "dash") showView();
  else $(`#${id} h1`)?.focus({ preventScroll: true });
}

function setWho(email, signedIn) {
  for (const el of $$("[data-who]")) el.textContent = email ?? "";
  for (const el of $$("[data-signout]")) el.hidden = !signedIn;
}

// Only "not signed in" (401) asks for the password and only "not a host" (403) shows the host-list page. Anything else
// (server error, dropped connection) is a load failure with a retry, not a sign-in problem.
async function start() {
  try {
    const me = await api("/api/admin/me");
    setWho(me.email, true);
    const [, config] = await Promise.all([loadDinners(), api("/api/config").catch(() => ({}))]);
    preview = config.preview === true;
    show("dash");
  } catch (e) {
    if (e.status === 401) {
      setWho("", false);
      show("signin");
    } else if (e.status === 403) {
      const s = await api("/api/auth/get-session").catch(() => null);
      setWho(s?.user?.email, true);
      $("#user-id").textContent = s?.user?.id ?? "unknown";
      show("denied");
    } else {
      $("#failed-msg").textContent = e.status
        ? `The server answered with an error (${e.message}). Try again in a moment.`
        : "The connection dropped before the dashboard arrived. Check the connection and try again.";
      show("failed");
    }
  }
}
$("#failed-retry").onclick = () => { show("loading"); start(); };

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
const VIEWS = { bookings: "Bookings", handle: "To handle", kitchen: "Kitchen", cash: "Dinner cash", feedback: "Feedback", details: "Dinner details", menu: "Menu", album: "Photo album" };
const BOOKING_VIEWS = ["bookings", "handle", "kitchen", "feedback"]; // views drawn from the dinner's bookings
const viewName = () => (Object.hasOwn(VIEWS, location.hash.slice(1)) ? location.hash.slice(1) : "bookings");

function showView() {
  const v = viewName();
  if (location.hash !== `#${v}`) history.replaceState(null, "", `#${v}`); // unsupported link: show Bookings
  for (const k of Object.keys(VIEWS)) $(`#view-${k}`).hidden = k !== v;
  for (const a of $$("#nav a[href^='#']"))
    a.getAttribute("href") === `#${v}` ? a.setAttribute("aria-current", "page") : a.removeAttribute("aria-current");
  $("#nav-current").textContent = VIEWS[v];
  $("#topbar").hidden = v === "album"; // the album is site-wide
  setNav(false);
  loadView(v);
  scrollTo(0, 0);
  $(`#view-${v} h1`).focus({ preventScroll: true });
  // Opening a booking from To handle or search: its list is already here, so open it now rather than after the refresh.
  if (v === "bookings" && pendingOpen && bookings?.dinnerId === pendingOpen.dinnerId) openBooking(pendingOpen.id);
}
window.addEventListener("hashchange", () => { if (!$("#dash").hidden) showView(); });

// What the visible view needs, and nothing else. Data already loaded is drawn first, then refreshed. The one extra:
// the To handle count in the menu belongs to the selected dinner in every view, so its bookings are loaded once if
// the view doesn't load them itself.
function loadView(v = viewName()) {
  if (BOOKING_VIEWS.includes(v)) { drawBookings(); loadBookings(); }
  else if (v === "cash") { drawCash(); loadCash(); }
  else if (v === "album") { if (!album) loadAlbum(); loadGuestPhotos(); }
  if (!BOOKING_VIEWS.includes(v) && selectedId && bookings?.dinnerId !== selectedId) loadBookings();
}
for (const b of $$("[data-refresh]")) b.onclick = () => loadView();

// Phone: the navigation folds into a menu button; on laptop the sidebar is always open (CSS).
function setNav(open) {
  $("#nav-toggle").setAttribute("aria-expanded", open);
  $("#nav").classList.toggle("open", open);
}
$("#nav-toggle").onclick = () => setNav($("#nav-toggle").getAttribute("aria-expanded") !== "true");
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if ($("#nav").classList.contains("open")) { setNav(false); $("#nav-toggle").focus(); }
  else if (!$("#find-results").hidden && e.target.closest?.("#find, #find-results")) { clearFind(); $("#find-ref").focus(); }
});

// ---- Dinners ----
const past = (d) => new Date(d.startsAt) <= Date.now();
const statusText = (d) => (d.status === "published" ? "Published" : "Draft") + (past(d) ? " · past" : "");
const shortDate = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Dubai", weekday: "short", day: "numeric", month: "short", year: "numeric" });
const shortTime = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Dubai", hour: "numeric", minute: "2-digit", hour12: true });
const year = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Dubai", year: "numeric" });
// Date, time, public venue label and status; dinners that still read the same get their reference added. The exact
// address never appears here. The year shows only when it isn't this year. Same-day dinners differ by their time.
const dayLabel = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Dubai", weekday: "short", day: "numeric", month: "short" });
const dateLabel = (d) => (year.format(new Date(d.startsAt)) === year.format(new Date()) ? dayLabel : shortDate).format(new Date(d.startsAt));
const baseLabel = (d) => `${dateLabel(d)}, ${shortTime.format(new Date(d.startsAt))} · ${d.venue || "No venue yet"} · ${statusText(d)}`;
const label = (d) => {
  const base = baseLabel(d);
  return dinners.filter((x) => baseLabel(x) === base).length > 1 ? `${base} · ref ${d.id.slice(0, 6).toUpperCase()}` : base;
};
const selected = () => dinners.find((x) => x.id === selectedId);

async function loadDinners() {
  dinners = await api("/api/admin/dinners");
  if (selectedId === null || !dinners.some((d) => d.id === selectedId)) {
    // Open on the next published dinner; then the next draft; then the latest one.
    const upcoming = dinners.filter((d) => new Date(d.startsAt) > Date.now());
    const next = upcoming.find((d) => d.status === "published") ?? upcoming[0] ?? dinners.at(-1);
    selectedId = next?.id ?? null;
  }
  renderPicker();
  renderSelected();
}

function renderPicker() {
  remember();
  $("#pick").innerHTML = dinners.map((d) => `<option value="${d.id}">${esc(label(d))}</option>`).join("")
    + (selectedId === null ? `<option value="" selected>New dinner (unsaved)</option>` : "");
  if (selectedId) $("#pick").value = selectedId;
  $("#pick-shown").textContent = $("#pick").title = $("#pick").selectedOptions[0]?.textContent ?? "";
}

// The one place the selected dinner changes. Refused while the dinner editor is saving: the save's answer belongs to
// the dinner on screen, and its fields stay locked until it arrives.
function selectDinner(id) {
  if (savingDinner) return false;
  if (id === selectedId) return true;
  selectedId = id;
  selectionVersion++;
  pendingOpen = null;
  renderPicker();
  renderSelected();
  return true;
}
$("#pick").onchange = () => { if (!selectDinner($("#pick").value || null)) $("#pick").value = selectedId ?? ""; };
$("#new").onclick = () => {
  if (!selectDinner(null)) return;
  if (viewName() !== "details") location.hash = "details";
  $("[name=date]").focus();
};

// Everything that follows the selected dinner.
function renderSelected() {
  renderDetails();
  renderMenu(selected());
  bookings = null; bookingsReq++; bookingsError = null;
  openRows.clear();
  drawAttentionCount();
  if (!$("#dash").hidden) loadView(); // on start, showView loads
}

// ---- Dinner details ----
// Unsaved edits are kept per dinner ("new" for an unsaved one), so switching dinners or views never discards them.
const detailDrafts = new Map();
let savingDinner = false;
const draftKey = () => selectedId ?? "new";

function renderDetails() {
  const d = selected(), form = $("#editor"), draft = detailDrafts.get(draftKey());
  $("#edit-error").textContent = $("#edit-ok").textContent = "";
  // The editor shows the saved values; the header carries only the date and a Draft flag.
  $("#editor-title").textContent = d ? "Dinner details" : "New dinner";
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

// While Save, Publish or Unpublish is in flight, the editor fields, the dinner selector, New dinner and opening a
// booking on another dinner are locked (selectDinner refuses), so nothing the host does can be overwritten by the
// response. The response is applied to the dinner it belongs to (no full reload: other dinners, menu drafts and the
// album are untouched).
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
    if (!id) { selectedId = saved.id; selectionVersion++; renderMenu(selected()); }
    else if (selectedId === saved.id) menuLabelNote();
    renderPicker();
    renderDetails();
    $("#edit-ok").textContent = msg;
    // Never show the old capacity or price again: drop this dinner's bookings and cash, and reload the visible view.
    if (bookings?.dinnerId === saved.id) { bookings = null; bookingsReq++; }
    if (cash?.dinnerId === saved.id) cash = null;
    loadView();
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

// ---- Bookings, kitchen and feedback (Tickets 06 and 10) ----
let bookings = null;        // { dinnerId, capacity, confirmedSeats, heldSeats, bookings: [...] } for the selected dinner
let bookingsReq = 0;
let bookingsError = null;
const openRows = new Set(); // booking ids the host has expanded on this dinner; kept across refreshes
const BOOKING = { confirmed: "Confirmed", held: "Held", released: "Released", expired: "Hold expired", cancelled: "Cancelled by guest" };
const PAYMENT = { paid: "Paid", processing: "Processing", awaiting: "Awaiting payment", failed: "Payment failed",
  cancelled: "Cancelled", none: "No payment yet", refund_needed: "Paid · refund needed", paid_extra_refund: "Paid · extra payment to refund",
  refund_pending: "Refund pending", refunded: "Refunded", refund_failed: "Refund failed" }; // Ticket 08 (simulated until Ziina)
const PAY_TONE = { paid: "ok", processing: "wait", awaiting: "wait", failed: "bad", cancelled: "off", none: "off", refund_needed: "bad", paid_extra_refund: "bad", refund_pending: "wait", refunded: "ok", refund_failed: "bad" };
const BOOK_TONE = { confirmed: "ok", held: "wait", released: "off", expired: "off", cancelled: "off" };

async function loadBookings() {
  const id = selectedId, req = ++bookingsReq;
  if (!id) return drawBookings();
  try {
    const data = await api(`/api/admin/dinners/${id}/bookings`);
    if (req !== bookingsReq || id !== selectedId) return; // a newer request or another dinner took over
    bookings = { dinnerId: id, ...data };
    bookingsError = null;
    drawBookings();
    if (pendingOpen?.dinnerId === id) openBooking(pendingOpen.id);
  } catch (err) {
    if (req !== bookingsReq || id !== selectedId) return;
    if (err.status === 401) return start();
    bookingsError = err.message; // keep what was shown; say the refresh failed
    drawBookings();
  }
}
document.addEventListener("click", (e) => { if (e.target.matches("[data-retry-bookings]")) loadBookings(); });
// Remember which bookings the host opened, so a refresh redraws them open.
document.addEventListener("toggle", (e) => {
  const id = e.target.matches?.("details.booking") && e.target.dataset.id;
  if (id) e.target.open ? openRows.add(id) : openRows.delete(id);
}, true);

const OTHER_DIET = "Other (add a note)";
const dietCell = (g) => (g.diet === OTHER_DIET ? `<strong>Other:</strong> ${esc(g.notes) || `<span class="muted">no note</span>`}` : esc(g.diet));
const tag = (tone, text) => `<span class="pill pill-${tone}">${esc(text)}</span>`;
const allergyList = (g) => g.allergies.length ? `<span>${g.allergies.map((a) => `<span class="allergen">${esc(a)}</span>`).join(" ")}</span>` : `<span class="muted">None</span>`;
const seatsWord = (n) => `${n} ${n === 1 ? "seat" : "seats"}`;

// What needs the host on this dinner. `list`: bookings the host must act on (the Worker's needsAction: a flagged
// refund, an extra payment to refund, a failed refund...). `waiting`: ordinary pending refunds, nothing to do unless
// they fail. `address`: an upcoming dinner with confirmed guests and no exact address (reminders wait for it;
// `reminders` of them are already due). The count is what the host can act on.
const actionable = (x) => x.needsAction;
function attentionOf(b) {
  const d = dinners.find((x) => x.id === b.dinnerId);
  const reminders = b.remindersOnHold ?? 0;
  const address = reminders > 0 || (!!d && !d.address?.trim() && !past(d) && b.confirmedSeats > 0);
  const list = b.bookings.filter(actionable), waiting = b.bookings.filter((x) => x.attention && !actionable(x));
  return { list, waiting, reminders, address, total: list.length + (address ? 1 : 0) };
}
// Shown beside To handle (and on the phone menu button) only once the selected dinner's bookings are loaded, so it
// never shows another dinner's number.
function drawAttentionCount() {
  const shown = bookings?.dinnerId === selectedId, n = shown ? attentionOf(bookings).total : 0;
  $("#nav-attn").hidden = $("#toggle-attn").hidden = !n;
  $("#nav-attn").innerHTML = `<span class="nav-count" aria-hidden="true">${n}</span><span class="visually-hidden">, ${n} for this dinner</span>`;
  $("#toggle-attn").innerHTML = `<span class="nav-count" aria-hidden="true">${n}</span><span class="visually-hidden">, ${n} to handle</span>`;
  $("#bookings-count").hidden = !shown;
  if (shown) $("#bookings-count").textContent = bookings.bookings.filter((x) => x.booking !== "cancelled").length;
}

// Draws only the visible bookings-based view. The open rows and the focused control survive the redraw.
function drawBookings() {
  drawAttentionCount();
  const v = viewName();
  if (!BOOKING_VIEWS.includes(v)) return;
  const el = $(`#${v}-body`), d = selected();
  const fk = document.activeElement?.closest?.(`#${v}-body`) ? document.activeElement.dataset.fk : null;
  const failed = bookingsError
    ? `<div class="load-fail" role="alert"><p class="form-error">${bookings ? "The latest bookings couldn’t be loaded; showing what was loaded before." : "Bookings couldn’t be loaded."} (${esc(bookingsError)})</p>
       <button type="button" class="btn btn-ghost" data-retry-bookings data-fk="retry">Try again</button></div>` : "";
  if (!d) el.innerHTML = `<p class="fine">Save the new dinner first. Its bookings appear here.</p>`;
  else if (bookings?.dinnerId !== d.id) el.innerHTML = failed || `<p class="muted" role="status">Loading bookings…</p>`;
  else el.innerHTML = failed + { bookings: bookingsHtml, handle: handleHtml, kitchen: kitchenHtml, feedback: feedbackHtml }[v](bookings);
  if (fk) el.querySelector(`[data-fk="${fk}"]`)?.focus({ preventScroll: true });
}

// ---- Find a booking by the reference a guest quotes (AB-…), across all dinners ----
// Only the newest search answers. It opens the booking by itself only when nothing changed meanwhile (same dinner
// choice, no dinner save in progress) and the booking is in that dinner's list; otherwise each match is listed with
// what can be done about it.
let pendingOpen = null;     // { id, dinnerId }: open this booking once its dinner's bookings are drawn
let findSeq = 0, findHits = [], lastRef = "";
function clearFind() { findSeq++; findHits = []; $("#find-results").hidden = true; $("#find-results").innerHTML = ""; }
function findNote(html) { $("#find-results").innerHTML = html; $("#find-results").hidden = false; }

const hitWhere = (h) => { const d = dinners.find((x) => x.id === h.dinnerId); return d ? baseLabel(d) : "a dinner that no longer exists"; };
function hitHtml(h) {
  const who = esc(h.bookerName || "Guest details not entered yet"), seats = seatsWord(h.seats);
  // Booking state and payment outcome come from the server separately: a lapsed hold can still have a late payment.
  const booking = h.status === "expired" ? `Hold expired ${dubai.date(h.holdExpiresAt)}, ${dubai.time(h.holdExpiresAt)}`
    : h.status === "released" ? "Hold released" : BOOKING[h.status] ?? h.status;
  const unpaid = ["none", "failed", "cancelled"].includes(h.payment);
  const payment = h.payment === "none" ? "No payment made" : PAYMENT[h.payment] ?? h.payment;
  return `<li><p><strong>${esc(h.reference)}</strong> · ${who} · ${seats}<br>${tag(BOOK_TONE[h.status] ?? "off", booking)} ${tag(PAY_TONE[h.payment] ?? "off", payment)}
    <br><span class="fine">${esc(hitWhere(h))}</span></p>
    ${h.listed ? `<button type="button" class="btn btn-ghost btn-sm" data-hit="${h.id}">Open booking</button>`
      : `<p class="fine">${unpaid ? "Not in the booking list: no payment was made and no seats are held, so there is nothing to do."
        : "Not in the booking list: no seats are held and the payment hasn’t completed. If it completes, the booking appears in the list with a refund to make."}</p>`}</li>`;
}
function showHits(hits, ref, intro = "") {
  findHits = hits;
  if (!hits.length) return findNote(`<p>No booking has the reference <strong>${esc(ref.toUpperCase())}</strong>. Check it with the guest.</p>
    <button type="button" class="link" data-find-close>Close</button>`);
  findNote(`${intro ? `<p class="find-why">${intro}</p>` : ""}${hits.length > 1 ? `<p>${hits.length} bookings share this reference. Ask the guest for the booker’s name or email.</p>` : ""}
    <ul class="hits">${hits.map(hitHtml).join("")}</ul><button type="button" class="link" data-find-close>Close</button>`);
}

$("#find").onsubmit = async (e) => {
  e.preventDefault();
  const ref = $("#find-ref").value.trim();
  if (!ref) return $("#find-ref").focus();
  const seq = ++findSeq, version = selectionVersion;
  lastRef = ref;
  findNote(`<p>Looking for ${esc(ref.toUpperCase())}…</p>`);
  try {
    const hits = await api(`/api/admin/bookings?ref=${encodeURIComponent(ref)}`);
    if (seq !== findSeq) return; // a newer search (or Close) took over
    const one = hits.length === 1 && hits[0].listed ? hits[0] : null;
    if (one && version === selectionVersion && !savingDinner) {
      showHits(hits, ref);
      goToBooking(one);
    } else {
      showHits(hits, ref, one && savingDinner ? "The dinner editor is still saving, so this booking wasn’t opened. Open it when the save finishes."
        : one && version !== selectionVersion ? "You changed dinner while this search ran, so it didn’t switch you back. Open it when you’re ready." : "");
    }
  } catch (err) {
    if (seq !== findSeq) return;
    if (err.status === 401) return start();
    findNote(`<p class="form-error">${esc(err.status ? err.message : "The search couldn’t reach the server. Try again.")}</p>
      <button type="button" class="link" data-find-close>Close</button>`);
  }
};
document.addEventListener("click", (e) => {
  if (e.target.matches("[data-find-close]")) { clearFind(); return $("#find-ref").focus(); }
  const id = e.target.dataset?.hit;
  if (!id) return;
  const h = findHits.find((x) => x.id === id);
  if (h && !goToBooking(h)) {
    showHits(findHits, lastRef, "The dinner editor is still saving. Open the booking when the save finishes.");
    $(`[data-hit="${id}"]`)?.focus();
  }
});

// Selects the booking's dinner, shows Bookings and opens the row (now, or when its list arrives).
function goToBooking(h) {
  const changed = h.dinnerId !== selectedId;
  if (changed && !selectDinner(h.dinnerId)) return false;
  pendingOpen = { id: h.id, dinnerId: h.dinnerId };
  if (viewName() !== "bookings") location.hash = "bookings"; // showView draws and loads; loadBookings opens it
  else if (bookings?.dinnerId === h.dinnerId) openBooking(h.id);
  else if (!changed) loadBookings(); // a dinner change already started its load
  return true;
}
function openBooking(id) {
  pendingOpen = null;
  const el = $(`#b-${id}`);
  if (!el) {
    findNote(`<p>That booking isn’t in this dinner’s list any more. Refresh, then search again.</p><button type="button" class="link" data-find-close>Close</button>`);
    return;
  }
  for (const f of $$(".booking.found")) f.classList.remove("found");
  el.open = true;
  openRows.add(id);
  el.classList.add("found");
  el.scrollIntoView({ block: "start" });
  el.querySelector("summary").focus({ preventScroll: true });
}
// To handle: open the booking in Bookings (Back returns here), or go to the field that fixes a dinner task.
document.addEventListener("click", (e) => {
  const id = e.target.dataset?.open, field = e.target.dataset?.fix;
  if (id) goToBooking({ id, dinnerId: selectedId });
  else if (field) {
    addEventListener("hashchange", () => $(`#editor [name=${field}]`).focus(), { once: true }); // runs after showView
    location.hash = "details";
  }
});

function bookingRow(x) {
  const name = x.booker.name || "Guest details not entered yet";
  const until = x.booking === "held" ? ` until ${dubai.time(x.holdExpiresAt)}` : "";
  const guests = x.guests.length
    ? x.guests.map((g) => `${esc(g.name)}${g.allergies.length ? ` <span class="g-alg" title="Allergies: ${esc(g.allergies.join(", "))}">${esc(g.allergies.join(", "))}</span>` : ""}`).join(" · ")
    : `<span class="muted">Not entered yet</span>`;
  return `<details class="booking${actionable(x) ? " needs" : ""}" id="b-${x.id}" data-id="${x.id}"${openRows.has(x.id) ? " open" : ""}>
    <summary data-fk="s-${x.id}">
      <span class="b-name"><strong>${esc(name)}</strong>${x.test ? ` <span class="test">test</span>` : ""}<small class="b-ref">${x.reference}</small></span>
      <span class="b-seats">${seatsWord(x.seats)}</span>
      <span class="b-guests">${guests}</span>
      <span class="b-state"><span class="b-k">Booking</span>${tag(BOOK_TONE[x.booking], BOOKING[x.booking] + until)}${x.noShow ? ` ${tag("off", "No-show")}` : ""}</span>
      <span class="b-state"><span class="b-k">Payment</span>${tag(PAY_TONE[x.payment], PAYMENT[x.payment])}</span>
      <span class="b-open" aria-hidden="true"></span>
    </summary>
    <div class="b-body">
      ${x.attention ? `<p class="attention-note">${esc(x.attention)}</p>` : ""}
      ${x.cancellation ? `<p class="cancel-note">Cancelled by ${esc(x.booker.name || "the guest")} through Manage Booking on ${dubai.date(x.cancellation.at)} at ${dubai.time(x.cancellation.at)}.
        ${seatsWord(x.cancellation.seatsReleased)} released to sale.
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
}

// Bookings: one line of seats, then the list. What needs the host lives in To handle; alert rows stay marked here.
function bookingsHtml(b) {
  const anyTest = b.bookings.some((x) => x.test);
  const open = Math.max(b.capacity - b.confirmedSeats - b.heldSeats, 0);
  // Active bookings first; cancelled ones in their own group so they can't be mistaken for guests who are coming.
  const active = b.bookings.filter((x) => x.booking !== "cancelled"), gone = b.bookings.filter((x) => x.booking === "cancelled");
  const cols = `<div class="b-cols" aria-hidden="true"><span>Booked by</span><span>Seats</span><span class="b-guests">Guests</span><span>Booking</span><span>Payment</span><span></span></div>`;
  return `
    <p class="seat-line"><strong>${b.confirmedSeats}</strong> of ${b.capacity} confirmed · <strong>${b.heldSeats}</strong> held · <strong>${open}</strong> open</p>
    ${active.length ? cols + active.map(bookingRow).join("") : `<p class="empty">No bookings yet. Confirmed bookings and guests in checkout appear here as soon as they reserve.</p>`}
    ${gone.length ? `<h2 class="label b-gone-h">Cancelled <span class="count">${gone.length}</span></h2><div class="b-gone">${gone.map(bookingRow).join("")}</div>` : ""}
    ${anyTest ? `<p class="fine b-test">Payments marked “test” are Ziina test-mode payments or development fixtures; no money moves. Refunds follow a test cancellation policy and are made in Ziina test mode or simulated. Live payments need the owner’s approval after Ticket 13.</p>` : ""}`;
}

// To handle: each card is the issue, the booking (or dinner) it belongs to, and the next step. The full explanation is in
// the booking's details. Needs you first; ordinary pending refunds below, uncounted.
function taskTitle(x) {
  if (x.cancellation?.refund?.needsReview) return "Check a refund in Ziina";
  if (x.payment === "refund_failed") return "Refund failed";
  if (x.refundsNeeded) return x.booking === "confirmed" || x.booking === "cancelled" ? "Refund an extra payment" : "Refund a late payment";
  if (x.booking === "cancelled" && !x.cancellation?.refund) return "Check whether a refund is owed";
  return "Needs a look";
}
function handleHtml(b) {
  const { list, waiting, reminders, address } = attentionOf(b);
  const who = (x) => `${esc(x.booker.name || "A booking")} · ${seatsWord(x.seats)} · ${x.reference}`;
  const card = (cls, title, sub, action) => `<li class="task ${cls}"><div class="task-text"><h3 class="task-h">${esc(title)}</h3>
      <p class="task-who">${sub}</p></div>${action}</li>`;
  const todo = list.map((x) => card("task-do", taskTitle(x), who(x),
    `<button type="button" class="btn btn-ghost btn-sm" data-open="${x.id}" data-fk="ao-${x.id}">Open booking</button>`));
  if (address) todo.push(card("task-do", "Add the exact address",
    reminders ? `${reminders} ${reminders === 1 ? "reminder waits" : "reminders wait"} for it` : `${seatsWord(b.confirmedSeats)} confirmed`,
    `<button type="button" class="btn btn-ghost btn-sm" data-fix="address" data-fk="fix-address">Edit dinner details</button>`));
  const pending = waiting.map((x) => card("task-wait", "Refund pending", who(x),
    `<button type="button" class="link" data-open="${x.id}" data-fk="ao-${x.id}">View booking</button>`));
  if (!todo.length && !pending.length) return `<p class="empty">Nothing to handle for this dinner.</p>`;
  return `${todo.length ? `<h2 class="label task-group">Needs you <span class="count">${todo.length}</span></h2><ul class="tasks">${todo.join("")}</ul>`
      : `<p class="empty">Nothing needs you right now.</p>`}
    ${pending.length ? `<h2 class="label task-group">In progress <span class="count count-off">${pending.length}</span></h2>
      <p class="fine">These clear by themselves when the refund completes.${preview ? " Refunds don’t run on this preview." : ""}</p><ul class="tasks">${pending.join("")}</ul>` : ""}`;
}

// ---------- Dinner cash (Ticket 11) ----------
// Captured sales, completed refunds, expenses and the balance, all computed by the server from Neon. The host adds,
// corrects and removes expense lines here; every save answers with the fresh summary.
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
  if (viewName() !== "cash") return; // drawn when its view opens
  const el = $("#cash-body");
  // Keep the caret where the host is typing: the redraw replaces the inputs.
  const a = document.activeElement, af = a?.closest?.("#cash-body form");
  const focus = af && a.name ? { eid: af.dataset.expense, name: a.name, start: a.selectionStart, end: a.selectionEnd } : null;
  if (!selected()) { el.innerHTML = `<p class="fine">Save the new dinner first. Its cash summary appears here.</p>`; return; }
  if (error) {
    el.innerHTML = `<p class="form-error" role="alert">Dinner cash couldn’t be loaded (${esc(error)}).</p>
      <button type="button" class="btn btn-ghost" data-retry-cash>Try again</button>`;
    return;
  }
  if (!cash || cash.dinnerId !== selectedId) { el.innerHTML = `<p class="muted" role="status">${loading ?? "Loading dinner cash…"}</p>`; return; }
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
    <div class="cash-col">
      <dl class="cash-sum" aria-label="Summary">
        <div><dt>Price per seat</dt><dd>${money(c.priceFils)}${booked.length ? `<small>Booked at ${booked.map((p) => `${money(p.unitPriceFils)} (${count(p.seats, "seat", "seats")})`).join(", ")}</small>` : ""}</dd></div>
        <div><dt>Captured sales</dt><dd>${money(l.capturedFils)}<small>${count(l.payments, "payment", "payments")}</small></dd></div>
        <div><dt>Completed refunds</dt><dd>${money(-l.refunds.completed.fils)}${l.refunds.completed.count ? `<small>${count(l.refunds.completed.count, "refund", "refunds")}</small>` : ""}</dd></div>
        <div><dt>Expenses</dt><dd>${money(-l.expensesFils)}${c.expenses.length ? `<small>${count(c.expenses.length, "line", "lines")}</small>` : ""}</dd></div>
        <div class="cash-total"><dt>Dinner balance</dt><dd>${money(l.balanceFils)}</dd></div>
      </dl>
      ${notDeducted.length ? `<p class="cash-note">Not deducted yet: ${notDeducted.join("; ")}. Only completed refunds are deducted.</p>` : ""}
      ${testLine}
      <p class="fine">From recorded payments, refunds and your expenses. It is not a Ziina payout: Ziina fees and payout timing aren’t included.</p>
    </div>
    <div class="cash-col">
      <h2 class="label">Expenses</h2>
      ${c.expenses.length ? c.expenses.map(line).join("") : `<p class="fine">No expenses recorded for this dinner yet.</p>`}
      <form class="cash-line cash-add" id="cash-add" novalidate>
        <label class="field">New expense<input name="description" value="${esc(n.desc)}" maxlength="120" placeholder="e.g. Produce, Al Aweer market" required></label>
        <label class="field cash-amt">AED<input name="amount" value="${esc(n.amt)}" inputmode="decimal" placeholder="0.00" required></label>
        <button class="btn btn-ghost"${n.busy ? " disabled" : ""}>${n.busy ? "Adding…" : "Add expense"}</button>
        <p class="form-error" role="alert">${esc(n.error)}</p></form>
    </div>`;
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
  return `<p class="noshow"><button type="button" class="link" data-noshow="${x.id}" data-mark="${!x.noShow}" data-fk="ns-${x.id}">${x.noShow ? "Undo no-show" : "Mark as no-show"}</button>
    <span class="fine">${x.noShow ? "Nobody from this booking came, so no feedback email is sent." : "Only if nobody from this booking came. It stops the feedback email; booking, payment and seats stay as they are."}</span></p>`;
}
function feedbackHtml(b) {
  const got = b.bookings.filter((x) => x.feedback);
  const sent = b.bookings.filter((x) => x.feedbackEmail === "sent").length;
  const noShows = b.bookings.filter((x) => x.noShow).length;
  const avg = got.length ? (got.reduce((n, x) => n + x.feedback.rating, 0) / got.length).toFixed(1) : null;
  const quotable = got.filter((x) => x.feedback.quoteOk).length;
  const d = selected();
  return `<section class="fb" aria-labelledby="fb-h">
    <div class="list-head"><h2 class="label" id="fb-h">Responses <span class="count">${got.length}</span></h2>
      <p class="fine">${[sent && `${sent} ${sent === 1 ? "survey email" : "survey emails"} sent`, avg && `average ${avg} of 5`,
        got.length && `${quotable} may be quoted`, noShows && `${noShows} ${noShows === 1 ? "no-show" : "no-shows"} (no email)`].filter(Boolean).join(" · ")}</p></div>
    ${got.length ? got.map((x) => feedbackItem(x, true)).join("")
      : `<p class="empty">No responses yet. ${d && !past(d) ? "This dinner hasn’t happened yet. " : ""}${preview
        ? "Survey emails are switched off on this preview."
        : "Survey emails go to each booker the morning after dinner; responses appear here."}</p>`}
    <p class="fine">Mark a no-show from the booking in Bookings, after the dinner has started.</p>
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
    // Read after the write so an older refresh or another no-show response cannot restore stale rows. The row stays
    // open and its button keeps focus (drawBookings).
    await loadBookings();
  } catch (err) {
    if (err.status === 401) return start();
    e.target.disabled = false;
    e.target.insertAdjacentHTML("afterend", ` <span class="form-error" role="alert">${esc(err.message)}</span>`);
  }
});

function kitchenHtml(b) {
  const confirmed = b.bookings.filter((x) => x.booking === "confirmed");
  // An "Other" diet shows its note in the diet; the Notes column appears only when someone has another note.
  const guests = confirmed.flatMap((x) => x.guests.map((g, i) => ({ ...g, party: i === 0, note: g.diet === OTHER_DIET ? "" : g.notes })));
  const notes = guests.some((g) => g.note);
  const seats = confirmed.reduce((n, x) => n + x.seats, 0);
  const tally = (list) => Object.entries(list.reduce((m, k) => (m[k] = (m[k] ?? 0) + 1, m), {})).sort((a, c) => c[1] - a[1]);
  const allergies = tally(guests.flatMap((g) => g.allergies));
  const diets = tally(guests.map((g) => (g.diet === OTHER_DIET ? "Other (see notes)" : g.diet)).filter((x) => x !== "No restriction"));
  const chips = (t, empty) => t.length ? t.map(([k, n]) => `<li><strong>${n}</strong> ${esc(k)}</li>`).join("") : `<li class="tally-none">${empty}</li>`;
  return `
    <dl class="brief">
      <div><dt>Covers</dt><dd><strong>${seats}</strong> confirmed${b.heldSeats ? ` <span class="muted">· ${b.heldSeats} on hold not counted</span>` : ""}</dd></div>
      <div><dt>Allergies</dt><dd><ul class="tally">${chips(allergies, "None declared")}</ul></dd></div>
      <div><dt>Diets</dt><dd><ul class="tally">${chips(diets, "No restrictions")}</ul></dd></div>
    </dl>
    ${guests.length < seats ? `<p class="fine">${seats - guests.length} confirmed ${seats - guests.length === 1 ? "seat has" : "seats have"} no guest details.</p>` : ""}
    ${guests.length ? `<table class="guests kitchen">
      <thead><tr><th scope="col">Guest</th><th scope="col">Allergies</th><th scope="col">Dietary preference</th>${notes ? `<th scope="col">Notes</th>` : ""}</tr></thead>
      <tbody>${guests.map((g) => `<tr class="${[g.allergies.length && "has-allergy", g.party && "party"].filter(Boolean).join(" ")}">
        <td data-l="Guest"><strong>${esc(g.name)}</strong></td><td data-l="Allergies">${allergyList(g)}</td>
        <td data-l="Diet">${dietCell(g)}</td>${notes ? `<td data-l="Notes"${g.note ? "" : ` class="k-none"`}>${esc(g.note) || `<span class="muted">—</span>`}</td>` : ""}</tr>`).join("")}</tbody>
    </table>` : `<p class="empty">No confirmed guests yet. The kitchen brief lists confirmed guests only.</p>`}`;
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
  $("#menu-for").textContent = `The homepage shows it as “${menuDraft.confirmed ? "The menu" : "Sample menu"}”${d.status === "published" ? "" : " once the dinner is published"}.`;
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
// One public collection: the Photo Album page shows every eligible photo in album order (published, and with
// permission when the photo shows guests or team members); Past dinners on the homepage shows the `latest` most
// recently published of them. Permission is per photo and also covers the fixed homepage photos.
let album = null;            // { version, library, fixed, latest, max }
let albumDraft = [], permDraft = {};
const libFor = (file) => album.library.find((l) => l.file === file);
const thumb = (file) => `${libFor(file).path}-480.webp`; // photos with people load through the host's private preview

async function loadAlbum() {
  $("#album-load").hidden = true;
  $("#album-form").hidden = !album;
  $("#album-loading").hidden = !!album;
  try {
    applyAlbum(await api("/api/admin/album"));
    $("#album-form").hidden = false;
  } catch (err) {
    if (err.status === 401) return start();
    $("#album-form").hidden = true;
    $("#album-load").hidden = false;
    $("#album-load-msg").textContent = `The photo album couldn’t be loaded (${err.message}). Dinner editing still works.`;
  } finally {
    $("#album-loading").hidden = true;
  }
}
$("#album-retry").onclick = loadAlbum;

function applyAlbum(state) {
  album = state;
  albumDraft = state.album.map((p) => ({ ...p }));
  permDraft = { ...state.permissions };
  drawAlbum();
}

// Same rule as the Worker (publicPhotos, stampPublished): a photo keeps its publish date while it stays published and
// counts as newest when it is newly published; ties keep album order.
function albumStatuses() {
  const saved = new Map(album.album.map((p) => [p.file, p])), dated = album.album.some((p) => p.publishedAt);
  const when = (p) => { const s = saved.get(p.file); return s?.published ? (s.publishedAt ? Date.parse(s.publishedAt) : -Infinity) : dated ? Infinity : -Infinity; };
  const onPage = new Set([...album.onHomepage, ...Object.values(album.fixed).map((s) => (permDraft[s.file] ? s.file : s.substitute))]);
  const eligible = albumDraft.filter((p) => p.published && (!libFor(p.file).showsPeople || permDraft[p.file]));
  const newest = new Set(eligible.filter((p) => !onPage.has(p.file)).sort((a, b) => when(b) - when(a)).slice(0, album.latest).map((p) => p.file));
  return albumDraft.map((p) => {
    if (!p.published) return ["is-hidden", "Hidden: not published"];
    if (libFor(p.file).showsPeople && !permDraft[p.file]) return ["is-hidden", "Hidden: guest or team permission not confirmed"];
    if (newest.has(p.file)) return ["is-public", `In the Photo Album, and in Past dinners on the homepage (one of the ${album.latest} newest)`];
    return ["is-public", onPage.has(p.file) ? "In the Photo Album (the homepage already shows it elsewhere, so not in Past dinners)" : "In the Photo Album"];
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
  }).join("") || `<li class="fine">The album is empty. The Photo Album page says so, and Past dinners is hidden on the homepage until a photo is public.</li>`;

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

// ---- Guest photos (private dinner photo album) ----
// One library of guest uploads from every dinner, filtered by dinner and status. The supplied photography is the
// "Supplied photos" filter: shown read-only here with its existing permissions, and edited in Homepage album below.
let gp = null; // last /api/admin/guest-photos answer
const GP_STATUS = { pending: "Awaiting review", approved: "In the album", rejected: "Not added", removed: "Taken out of the album" };
const gpDinner = (id) => gp?.dinners.find((d) => d.id === id);
const gpLabel = (d) => `${dateLabel(d)} · ${d.venue || "No venue"}`;

// Each list request is numbered; an answer is used only if no newer request has started since (a slow answer for an
// earlier dinner never replaces the dinner now chosen). Nothing on screen is actionable while a list loads: choosing
// another dinner clears the previous one's photos at once; a refresh after a moderation action (keepMessage) leaves
// them visible but inert, and keeps that action's result on screen. A failed load leaves no photos behind.
let gpRequest = 0;
const gpClear = (summary = "") => { gp = null; $("#gp-list").innerHTML = ""; $("#gp-summary").textContent = summary; };
async function loadGuestPhotos({ keepMessage = false } = {}) {
  const dinner = $("#gp-dinner").value, mine = ++gpRequest;
  $("#gp-list").inert = true;
  if (!keepMessage) { $("#gp-error").textContent = ""; gpClear("Loading guest photos…"); }
  if (dinner === "supplied") return drawSupplied(mine);
  try {
    const out = await api(`/api/admin/guest-photos${dinner ? `?dinner=${encodeURIComponent(dinner)}` : ""}`);
    if (mine !== gpRequest) return;
    gp = out;
    drawGuestPhotos();
    $("#gp-list").inert = false;
  } catch (err) {
    if (mine !== gpRequest) return;
    if (err.status === 401) return start();
    gpClear();
    $("#gp-list").inert = false;
    const note = `Guest photos couldn’t be loaded (${err.message}). Choose the dinner again to retry.`;
    $("#gp-error").textContent = keepMessage && $("#gp-error").textContent ? `${$("#gp-error").textContent} ${note}` : note;
  }
}
$("#gp-dinner").onchange = () => loadGuestPhotos();
$("#gp-status").onchange = () => ($("#gp-dinner").value === "supplied" ? drawSupplied() : gp && drawGuestPhotos());

function drawDinnerFilter() {
  const sel = $("#gp-dinner"), keep = sel.value;
  sel.innerHTML = `<option value="">All dinners</option>${(gp?.dinners ?? []).map((d) =>
    `<option value="${d.id}">${esc(gpLabel(d))}${d.pending ? ` · ${d.pending} awaiting` : ""}</option>`).join("")}<option value="supplied">Supplied photos</option>`;
  sel.value = [...sel.options].some((o) => o.value === keep) ? keep : "";
}

function drawGuestPhotos() {
  drawDinnerFilter();
  $("#gp-status").disabled = false;
  const dinnerId = $("#gp-dinner").value, status = $("#gp-status").value, d = gpDinner(dinnerId), L = gp.limits;
  const photos = gp.photos.filter((p) => !status || p.status === status);
  $("#gp-status").disabled = !gp.enabled;
  // Album numbers: approved photos of each dinner in the order they were approved.
  const approvedOf = (id) => gp.photos.filter((p) => p.dinnerId === id && p.status === "approved").sort((a, b) => a.reviewedAt.localeCompare(b.reviewedAt));
  const number = (p) => approvedOf(p.dinnerId).indexOf(p) + 1;
  $("#gp-summary").textContent = !gp.enabled ? "Guest photo uploads are off on this site. Supplied photos are under the Dinner filter, and Homepage album below works as before."
    : `${d ? `${d.pending} awaiting review · ${d.approved} of ${L.shown} in the album · one photo per booking · uploads ${new Date(d.uploadsClose) > new Date() ? "open until the end of" : "ended after"} ${dateLabel({ startsAt: new Date(Date.parse(d.uploadsClose) - 1).toISOString() })}`
      : `${gp.dinners.reduce((n, x) => n + x.pending, 0)} awaiting review across all dinners`} · photos are deleted ${L.photoDays} days after upload · ${(gp.storageUsed / 1048576).toFixed(1)} of ${L.storageCap / 1048576} MB used across the site.`;
  $("#gp-list").innerHTML = photos.map((p) => {
    const dn = gpDinner(p.dinnerId), full = (dn?.approved ?? 0) >= L.shown, canAdd = p.status !== "approved";
    const swap = canAdd && full ? `<label class="field gp-swap">This album shows ${L.shown} photos. Swap one out:
        <select data-swap="${p.id}">${approvedOf(p.dinnerId).map((a, i) => `<option value="${a.id}">Photo ${i + 1}</option>`).join("")}</select></label>
        <button type="button" class="btn btn-ghost" data-act="approve" data-id="${p.id}">Swap in</button>` : "";
    const actions = p.status === "pending" ? `${swap || `<button type="button" class="btn btn-ghost" data-act="approve" data-id="${p.id}">Approve</button>`}
          <button type="button" class="link" data-act="reject" data-id="${p.id}">Don’t add</button>`
      : p.status === "approved" ? `<button type="button" class="link" data-act="remove" data-id="${p.id}">Take out of the album</button>`
      : swap || `<button type="button" class="link" data-act="approve" data-id="${p.id}">Add to the album</button>`;
    return `<li class="gp-card">
      <a href="/api/admin/guest-photos/${p.id}/image" target="_blank" rel="noopener"><img src="/api/admin/guest-photos/${p.id}/image" loading="lazy" alt="Guest photo from ${esc(dn ? gpLabel(dn) : "a dinner")}"></a>
      <div>
        <p class="album-status ${p.status === "approved" ? "is-public" : p.status === "pending" ? "" : "is-hidden"}">${GP_STATUS[p.status]}${p.status === "approved" ? ` · photo ${number(p)}` : ""}</p>
        <p class="fine">${dinnerId ? "" : `${esc(dn ? gpLabel(dn) : "")} · `}${esc(p.reference)} · added ${esc(dateLabel({ startsAt: p.uploadedAt }))} · deleted after ${esc(dateLabel({ startsAt: p.expiresAt }))} · ${Math.round(p.bytes / 1024)} KB</p>
        <div class="gp-actions">${actions}</div>
        <p class="fine">${p.publicOk ? "The guest allowed public use." : "Private album only: the guest didn’t allow public use."}
          ${p.publicOk ? `<button type="button" class="link" data-act="withdraw" data-id="${p.id}">Record that they withdrew it</button>` : ""}</p>
        <label class="check"><input type="checkbox" data-perm="peopleCleared" data-id="${p.id}" ${p.peopleCleared ? "checked" : ""}> Recognisable people in it agreed to public use</label>
        <label class="check"><input type="checkbox" data-perm="publicSelected" data-id="${p.id}" ${p.publicSelected ? "checked" : ""} ${p.publicOk && p.peopleCleared ? "" : "disabled"}> Selected for future public use</label>
      </div>
    </li>`;
  }).join("") || (gp.enabled ? `<li class="fine">${gp.photos.length ? "No photos with this status." : "No guest photos yet. They appear here when guests use their album link."}</li>` : "");
}

// An action's result belongs to the list it was taken on. If the host has since chosen another dinner (any newer list
// request), the answer changes nothing on screen: not the list, the message or the focus. On the same dinner its error
// stays visible through the refresh.
async function gpSend(id, body, focus) {
  const asked = gpRequest;
  $("#gp-error").textContent = "";
  $("#gp-list").inert = true; // no second action on a list that is about to change
  let failure = null;
  try {
    await api(`/api/admin/guest-photos/${id}`, { method: "POST", body: JSON.stringify(body) });
  } catch (err) {
    if (err.status === 401) return start();
    failure = err.message;
  }
  if (asked !== gpRequest) return;
  if (failure) $("#gp-error").textContent = failure; // stays through the refresh below
  const refresh = loadGuestPhotos({ keepMessage: true }), mine = gpRequest;
  await refresh;
  if (mine === gpRequest) ($(focus) ?? $("#gp-status")).focus();
}
$("#gp-list").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-act]");
  if (!b) return;
  const id = b.dataset.id, act = b.dataset.act;
  if (act === "withdraw") return gpSend(id, { action: "permissions", publicOk: false }, `[data-perm="peopleCleared"][data-id="${id}"]`);
  gpSend(id, { action: act, replace: $(`[data-swap="${id}"]`)?.value ?? null }, "#gp-list button");
});
$("#gp-list").addEventListener("change", (e) => {
  const c = e.target.closest("input[data-perm]");
  if (c) gpSend(c.dataset.id, { action: "permissions", [c.dataset.perm]: c.checked }, `[data-perm="${c.dataset.perm}"][data-id="${c.dataset.id}"]`);
});

// The supplied photography, under its existing permissions (Homepage album below is where those change).
async function drawSupplied(mine = gpRequest) {
  $("#gp-status").disabled = true;
  if (!album) await loadAlbum();
  if (!album || mine !== gpRequest) return;
  $("#gp-list").inert = false;
  $("#gp-summary").textContent = `${album.library.length} supplied photos. They belong to no single dinner, so they stay in this collection; edit them in Homepage album below.`;
  $("#gp-list").innerHTML = album.library.map((l) => `<li class="gp-card">
      <img src="${l.path}-480.webp" loading="lazy" alt="${esc(l.alt)}">
      <div><p class="album-status ${!l.showsPeople || album.permissions[l.file] ? "is-public" : "is-hidden"}">${l.file.toUpperCase()}</p>
        <p class="fine">${l.showsPeople ? (album.permissions[l.file] ? "Shows people · permission to publish confirmed" : "Shows people · permission not confirmed") : "No guests or team shown"}</p></div>
    </li>`).join("");
}

start();
