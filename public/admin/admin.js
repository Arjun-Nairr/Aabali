// Host desk ("The table"). Auth goes through /api/auth/* (proxied to Neon Auth); dinners, bookings, cash, menus and the
// album through /api/admin/*. Three places, as hash routes: #today, #dinners and #album. One dinner is
// #dinner/<id>/<tab> (bookings = Guests, kitchen, details, menu, cash, feedback); a new, unsaved dinner is
// #dinner/new/details. Each view loads only its own data when it opens: Guests, Kitchen and Feedback share the dinner's
// bookings, Cash loads the cash summary, the album loads on its first visit (guest photos on every visit). Today, Dinners
// and Find read every dinner's bookings through the same per-dinner request (the overview), so they apply the same
// to-handle rules as the dinner's own Guests tab.
const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const esc = (v) => String(v ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
let dinners = [];
// null = new, unsaved dinner. Remembered for this tab, so old single-view links (#kitchen) keep the same dinner.
let selectedId = (() => { try { return sessionStorage.getItem("aabali.admin.dinner"); } catch { return null; } })();
const remember = () => { try { selectedId ? sessionStorage.setItem("aabali.admin.dinner", selectedId) : sessionStorage.removeItem("aabali.admin.dinner"); } catch {} };
let selectionVersion = 0; // bumped on every dinner change, so a late answer can tell the host has moved on
let signUp = false;
let preview = false;      // public preview: payments and scheduled emails are off (GET /api/config)
let hostName = "";        // first name for the greeting, when the account has one

async function api(path, opts = {}) {
  const r = await fetch(path, { ...opts, headers: { "content-type": "application/json", ...opts.headers } });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(body?.error || body?.message || `Request failed (${r.status})`), { status: r.status, needsConfirm: body?.needsConfirm, stale: body?.stale });
  return body;
}

function show(id) {
  $("#gate").hidden = id === "dash";
  $("#dash").hidden = id !== "dash";
  for (const s of ["loading", "signin", "reset", "denied", "failed"]) $(`#${s}`).hidden = s !== id;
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
  overview.clear(); overviewAt = 0; overviewSeq++; overviewBusy = false; photoSeq++; photoReq = null;
  try {
    const me = await api("/api/admin/me");
    setWho(me.email, true);
    const [, config, session] = await Promise.all([loadDinners(), api("/api/config").catch(() => ({})), api("/api/auth/get-session").catch(() => null)]);
    preview = config.preview === true;
    const name = session?.user?.name?.trim() ?? "";
    hostName = name && name !== me.email ? name.split(/\s+/)[0] : "";
    show("dash"); // Today and Dinners load the overview and photo count themselves; any other view still needs the counts
    loadOverview();
    loadPhotoCount();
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
  $("#signin h1").textContent = signUp ? "Create the host account" : "Host sign in";
  $("#password-label").textContent = signUp ? "Choose a password (8 characters or more)" : "Password";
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

// ---- Forgotten password: a code by email, then a new password ----
function resetStep(sent) {
  $("#code-form").hidden = sent;
  $("#reset-form").hidden = $("#code-again").hidden = !sent;
  for (const p of $$("#reset .form-error")) p.textContent = "";
  $("#reset-form").reset();
}
$("#forgot").onclick = () => {
  $("#code-form [name=email]").value = $("#auth-form [name=email]").value;
  resetStep(false);
  show("reset");
};
$("#code-again").onclick = () => { resetStep(false); $("#code-form [name=email]").focus(); };
$("#reset-back").onclick = () => show("signin");
async function resetSubmit(e, work) {
  e.preventDefault();
  const error = e.target.querySelector(".form-error"), btn = e.target.querySelector("button");
  error.textContent = "";
  btn.disabled = true;
  try { await work(); } catch (err) {
    error.textContent = /otp/i.test(err.message) ? "That code didn’t work. Check it, or send another code."
      : err.status ? err.message : "We couldn’t reach the server. Check your connection and try again.";
  } finally { btn.disabled = false; }
}
const post = (path, body) => api(path, { method: "POST", body: JSON.stringify(body) });
$("#code-form").addEventListener("submit", (e) => resetSubmit(e, async () => {
  const email = e.target.querySelector("[name=email]").value.trim();
  await post("/api/auth/email-otp/request-password-reset", { email });
  resetStep(true);
  $("#reset-sent").textContent = `If ${email} has an account, a 6-digit code is on its way. It works for a few minutes. Check your spam folder too.`;
  $("#reset-form [name=otp]").focus();
}));
$("#reset-form").addEventListener("submit", (e) => resetSubmit(e, async () => {
  const email = $("#code-form [name=email]").value.trim(), f = new FormData(e.target), password = f.get("password");
  await post("/api/auth/email-otp/reset-password", { email, otp: f.get("otp").trim(), password });
  resetStep(false);
  // The password is saved from here on: if signing in fails, say that on the sign-in page instead.
  try { await post("/api/auth/sign-in/email", { email, password }); } catch {
    $("#auth-form [name=email]").value = email;
    show("signin");
    $("#auth-error").textContent = "Your new password is saved. Please sign in with it.";
    return;
  }
  await start();
}));

for (const b of $$("[data-signout]")) b.onclick = async () => {
  await api("/api/auth/sign-out", { method: "POST", body: "{}" }).catch(() => {});
  history.replaceState(null, "", location.pathname + location.search);
  start();
};

// ---- Theme: Light, Dark or Auto (follows the device), kept in this browser ----
const THEMES = ["light", "dark", "auto"];
const THEME_ICON = {
  light: '<circle cx="12" cy="12" r="4"/><path d="M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M5.3 18.7l1.4-1.4M17.3 6.7l1.4-1.4"/>',
  dark: '<path d="M19.5 14.5A8 8 0 0 1 9.5 4.5a8 8 0 1 0 10 10Z"/>',
  auto: '<circle cx="12" cy="12" r="8"/><path d="M12 4a8 8 0 0 1 0 16Z" fill="currentColor"/>',
};
const themeWord = (t) => t[0].toUpperCase() + t.slice(1);
function applyTheme() {
  const pref = document.documentElement.dataset.pref;
  document.documentElement.dataset.theme = pref === "dark" || (pref === "auto" && matchMedia("(prefers-color-scheme: dark)").matches) ? "dark" : "light";
  for (const b of $$("[data-theme-set]")) b.setAttribute("aria-pressed", String(b.dataset.themeSet === pref));
  const next = THEMES[(THEMES.indexOf(pref) + 1) % 3], cycle = $("[data-theme-cycle]");
  cycle.setAttribute("aria-label", `Appearance: ${themeWord(pref)}. Switch to ${themeWord(next)}`);
  cycle.querySelector("svg").innerHTML = THEME_ICON[pref];
}
function setTheme(pref) {
  document.documentElement.dataset.pref = pref;
  try { localStorage.setItem("aabali.admin.theme", pref); } catch {}
  applyTheme();
}
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", applyTheme);
applyTheme();

// ---- Toast: short confirmations and "can't do that now" notes ----
let toastTimer;
function toast(msg) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove("show"), 4200);
}
const SAVING_NOTE = "The dinner details are still saving. Try again when the save finishes.";

// ---- Routes ----
const TABS = { bookings: "Guests", kitchen: "Kitchen", details: "Details", menu: "Menu", cash: "Cash", feedback: "Feedback" };
const PAGES = { today: "Today", dinners: "Dinners", album: "Photo album" };
const BOOKING_VIEWS = ["bookings", "kitchen", "feedback"]; // views drawn from the dinner's bookings
const dinnerHash = (id, tab = "bookings") => `#dinner/${id ?? "new"}/${tab}`;
function route() {
  const [p, id, tab] = location.hash.slice(1).split("/");
  // A "new dinner" history entry whose save has since finished (the host left during it) means that saved dinner.
  if (p === "dinner") return { page: "dinner", id: id === "new" ? savedNew.get(history.state?.newDinner) ?? null : id, tab: Object.hasOwn(TABS, tab) ? tab : "bookings" };
  if (Object.hasOwn(PAGES, p)) return { page: p };
  // Links from the previous dashboard (#bookings, #handle, #kitchen…) open that view of the remembered dinner.
  if (p === "handle" || Object.hasOwn(TABS, p)) return { page: "dinner", id: selectedId, tab: p === "handle" ? "bookings" : p };
  return { page: "today" };
}
const viewName = () => { const r = route(); return r.page === "dinner" ? r.tab : r.page; };

let lastShown = "";  // "<page>/<dinner id>" of the previous view, to tell a tab switch from arriving on a page
let pendingFocus = null; // a Details field to focus once Details shows ("address" from its task, "date" for a new dinner)
function showView() {
  let r = route();
  if (r.page === "dinner") {
    if (r.id && !dinners.some((d) => d.id === r.id)) r = { page: "dinners" }; // a dinner that no longer exists
    // While the dinner editor saves, the selected dinner can't change: stay on the dinner being saved.
    else if (r.id !== selectedId && !selectDinner(r.id)) { r.id = selectedId; toast(SAVING_NOTE); }
    if (r.page === "dinner" && !r.id) r.tab = "details"; // an unsaved dinner has only its details
  }
  const canonical = r.page === "dinner" ? dinnerHash(r.id, r.tab) : `#${r.page}`;
  if (location.hash !== canonical) history.replaceState(null, "", canonical);
  const v = viewName(), key = `${r.page}/${r.page === "dinner" ? r.id : ""}`, tabSwitch = key === lastShown;
  lastShown = key;
  for (const k of [...Object.keys(TABS), ...Object.keys(PAGES)]) $(`#view-${k}`).hidden = k !== v;
  $("#dinner-page").hidden = r.page !== "dinner";
  const area = r.page === "dinner" ? "dinners" : r.page;
  for (const a of $$("[data-nav]")) a.dataset.nav === area ? a.setAttribute("aria-current", "page") : a.removeAttribute("aria-current");
  $(".acct").open = false;
  if (r.page === "dinner") drawDinnerPage();
  setTitle();
  loadView(v);
  if (!tabSwitch) scrollTo(0, 0);
  const heading = r.page !== "dinner" ? $(`#view-${v} h1`) : tabSwitch ? $(`#view-${v} h2`) : $("#dinner-head h1");
  heading?.focus({ preventScroll: true });
  if (v === "details" && pendingFocus) {
    const f = $(`#editor [name=${pendingFocus}]`);
    pendingFocus = null;
    f.focus({ preventScroll: true });
    if (f.name === "address") f.scrollIntoView({ block: "center" });
  }
  // Opening a booking from a task or Find: its list may already be here, so open it now rather than after the refresh.
  if (v === "bookings" && pendingOpen && bookings?.dinnerId === pendingOpen.dinnerId && $(`#b-${pendingOpen.id}`)) openBooking(pendingOpen.id);
}
window.addEventListener("hashchange", () => { if (!$("#dash").hidden) showView(); });
function setTitle() {
  const r = route(), d = selected();
  document.title = `${r.page === "dinner" ? `${d ? dayLabel.format(new Date(d.startsAt)) : "New dinner"} · ${TABS[r.tab]}` : PAGES[r.page]} · A’abali Host`;
}

// What the visible view needs, and nothing else. Data already loaded is drawn first, then refreshed. On a dinner page
// the header's seat count and the Guests count come from the dinner's bookings, so they load once if the tab doesn't
// load them itself.
function loadView(v = viewName()) {
  if (BOOKING_VIEWS.includes(v)) { drawBookings(); loadBookings(); }
  else if (v === "cash") { drawCash(); loadCash(); }
  else if (v === "album") { if (!album) loadAlbum(); loadGuestPhotos(); }
  else if (v === "today" || v === "dinners") { drawOverviewViews(); loadOverview(); if (v === "today") loadPhotoCount(); }
  if (route().page === "dinner" && !BOOKING_VIEWS.includes(v) && selectedId && bookings?.dinnerId !== selectedId) loadBookings();
}
for (const b of $$("[data-refresh]")) b.onclick = () => loadView();

// ---- Dinners ----
// Tonight's dinner stays the current one while it's being served: it counts as past 6 hours after it starts. (No-shows and
// cancelling follow the real start time, on the server.)
const past = (d) => Date.parse(d.startsAt) + 6 * 36e5 <= Date.now();
const statusText = (d) => (d.status === "published" ? "Published" : "Draft") + (past(d) ? " · past" : "");
const shortDate = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Dubai", weekday: "short", day: "numeric", month: "short", year: "numeric" });
const shortTime = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Dubai", hour: "numeric", minute: "2-digit", hour12: true });
const year = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Dubai", year: "numeric" });
const hourNow = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Dubai", hour: "numeric", hourCycle: "h23" });
const calDay = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Dubai", day: "numeric" });
const calMonth = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Dubai", month: "short" });
// Date, time, public venue label and status. The exact address never appears here. The year shows only when it isn't
// this year. Same-day dinners differ by their time.
const dayLabel = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Dubai", weekday: "short", day: "numeric", month: "short" });
const thisYear = (iso) => year.format(new Date(iso)) === year.format(new Date());
const dateLabel = (d) => (thisYear(d.startsAt) ? dayLabel : shortDate).format(new Date(d.startsAt));
const dateLong = (d) => (thisYear(d.startsAt) ? dubai.date : dubai.dateYear)(d.startsAt);
const baseLabel = (d) => `${dateLabel(d)}, ${shortTime.format(new Date(d.startsAt))} · ${d.venue || "No venue yet"} · ${statusText(d)}`;
// Two dinners with the same date, time, venue and status are told apart by a short reference (as in Ticket 12).
const dinnerRef = (d) => dinners.filter((x) => baseLabel(x) === baseLabel(d)).length > 1 ? ` · ref ${d.id.slice(0, 6).toUpperCase()}` : "";
const dinnerLabel = (d) => baseLabel(d) + dinnerRef(d);
const selected = () => dinners.find((x) => x.id === selectedId);
// Whole days between today and the dinner, by the Dubai calendar.
const dayNumber = (iso) => Date.parse(dubai.ymd(iso));
const daysUntil = (d) => Math.round((dayNumber(d.startsAt) - dayNumber(new Date().toISOString())) / 864e5);
const when = (d) => { const n = daysUntil(d); return n === 0 ? (past(d) ? "Earlier today" : "Tonight") : n === 1 ? "Tomorrow" : n === -1 ? "Yesterday" : n < 0 ? `${-n} days ago` : `In ${n} days`; };
const upcomingDinners = () => dinners.filter((d) => !past(d));
const nextDinner = () => upcomingDinners().find((d) => d.status === "published") ?? upcomingDinners()[0];

async function loadDinners() {
  dinners = await api("/api/admin/dinners");
  if (selectedId === null || !dinners.some((d) => d.id === selectedId)) {
    // Old single-view links open on the next published dinner; then the next draft; then the latest one.
    const next = nextDinner() ?? dinners.at(-1);
    selectedId = next?.id ?? null;
  }
  remember();
  renderSelected();
}

// The dinners again, for a desk left open (another device may have added, changed or deleted one). An answer that started
// before a save here is dropped, and unsaved edits stay.
let dinnersStamp = 0; // bumped by every save here
async function refreshDinners() {
  const stamp = dinnersStamp, list = await api("/api/admin/dinners");
  if (savingDinner || stamp !== dinnersStamp) return;
  const before = selected();
  dinners = list;
  if (!before) return;
  const now = selected();
  if (!now) { // deleted elsewhere
    selectedId = nextDinner()?.id ?? dinners.at(-1)?.id ?? null; selectionVersion++; remember(); renderSelected();
    if (route().page === "dinner") showView();
  } else if (now.updatedAt !== before.updatedAt) {
    if (!detailDrafts.has(now.id)) renderDetails();
    renderMenu(now);
    if (route().page === "dinner") drawDinnerPage();
  }
}
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible" || $("#dash").hidden || Date.now() - overviewAt < 30000) return;
  if (!["album", "today", "dinners"].includes(viewName())) loadView();
  loadOverview();
});

// The one place the selected dinner changes. Refused while the dinner editor is saving: the save's answer belongs to
// the dinner on screen, and its fields stay locked until it arrives.
function selectDinner(id) {
  if (savingDinner) return false;
  if (id === selectedId) return true;
  selectedId = id;
  selectionVersion++;
  pendingOpen = null;
  remember();
  renderSelected();
  return true;
}
function newDinner() {
  if (!selectDinner(null)) return toast(SAVING_NOTE);
  pendingFocus = "date";
  if (location.hash !== dinnerHash(null, "details")) location.hash = dinnerHash(null, "details");
  else showView();
}

// Everything that follows the selected dinner. Its bookings start from the overview's copy (drawn at once, then
// refreshed by the view).
function renderSelected() {
  renderDetails();
  renderMenu(selected());
  bookings = selectedId && overview.has(selectedId) ? overview.get(selectedId) : null;
  bookingsReq++; bookingsError = null;
  openRows.clear();
  foundId = null;
  drawCounts();
}

// ---- One dinner's page: header and tabs ----
function bookingsFor(id) { return bookings?.dinnerId === id ? bookings : overview.get(id) ?? null; }
function drawDinnerPage() {
  const d = selected(), b = d ? bookingsFor(d.id) : null;
  const head = $("#dinner-head"), hadFocus = head.contains(document.activeElement);
  if (!d) {
    head.innerHTML = `<div><p class="eyebrow">Not saved yet</p><h1 class="h1" tabindex="-1">New dinner</h1>
      <p class="meta">Save the details to create it as a draft. Guests can’t see it until you publish it.</p></div>`;
  } else {
    const open = b ? Math.max(d.capacity - b.confirmedSeats - b.heldSeats, 0) : 0;
    head.innerHTML = `<div><p class="eyebrow">${esc(when(d))}</p><h1 class="h1" tabindex="-1">${esc(dateLong(d))}</h1>
        <p class="meta">${shortTime.format(new Date(d.startsAt))} · ${esc(d.venue || "No venue yet")} · ${aed(d.priceFils)} a seat${esc(dinnerRef(d))} ${statusPill(d)}</p></div>
      <div class="seats-mini">${b ? `${seatProgress(d.capacity, b.confirmedSeats)}
        <p><strong>${b.confirmedSeats} of ${d.capacity}</strong> confirmed${b.heldSeats ? ` · ${b.heldSeats} on hold` : ""} · ${open} available</p>`
        : `<p class="muted" role="status">${bookingsError ? "Seats couldn’t be loaded" : "Loading seats…"}</p>`}</div>`;
  }
  if (hadFocus) head.querySelector("h1").focus({ preventScroll: true });
  const v = viewName(), n = b ? attentionOf(b).total : 0;
  redraw($("#tabs"), (d ? Object.entries(TABS) : [["details", "Details"]]).map(([k, name]) =>
    `<a class="tab" href="${dinnerHash(d?.id, k)}"${k === v ? ' aria-current="page"' : ""}>${name}${k === "bookings" && n
      ? `<span class="count" aria-hidden="true">${n}</span><span class="visually-hidden">, ${n} ${n === 1 ? "needs" : "need"} you</span>` : ""}</a>`).join(""));
  $("#address-field").classList.toggle("needs-it", !!b && attentionOf(b).address);
  if (route().page === "dinner") setTitle();
}
const statusPill = (d) => past(d) ? `<span class="pill pill-off">Past</span>` : d.status === "published" ? `<span class="pill pill-ok">Published</span>` : `<span class="pill pill-draft">Draft</span>`;

const seatProgress = (capacity, confirmed) => `<progress class="seat-progress" value="${confirmed}" max="${capacity}" aria-label="Confirmed seats"></progress>`;

// ---- Overview: every dinner's bookings, for Today, Dinners and Find ----
// The same per-dinner request as the Guests tab, so the to-handle rules (attentionOf) are the dinner page's own.
// ponytail: one request per dinner, four at a time, reused for 30 s; add a server summary endpoint if the dinner list
// grows long enough for this to feel slow.
const overview = new Map(); // dinner id → { dinnerId, stamp, capacity, confirmedSeats, heldSeats, remindersOnHold, bookings }
let overviewAt = 0, overviewSeq = 0, overviewBusy = false, overviewFailed = 0;
let photosPending = 0, photosFailed = false, photoSeq = 0, photoReq = null;
// Every bookings request (Guests or the overview) takes a stamp when it starts. An answer is kept only if no answer to
// a later request has been kept for that dinner, and not if the dinner was edited after the request started (floor).
let fetchStamp = 0;
const bookingsFloor = new Map();
function keepBookings(id, data, stamp) {
  if (stamp <= (bookingsFloor.get(id) ?? 0) || (overview.get(id)?.stamp ?? 0) > stamp) return false;
  const b = { dinnerId: id, ...data, stamp };
  overview.set(id, b);
  if (id === selectedId) bookings = b;
  return true;
}
async function refreshBookings(id) { // one dinner for the overview (after its details are saved away from its page)
  const stamp = ++fetchStamp;
  try { if (keepBookings(id, await api(`/api/admin/dinners/${id}/bookings`), stamp)) drawOverviewViews(); }
  catch (e) { if (e.status === 401) start(); }
}
async function loadOverview(force = false) {
  if (!force && (overviewBusy || Date.now() - overviewAt < 30000)) return;
  const seq = ++overviewSeq;
  let i = 0, failed = 0, signedOut = false;
  overviewBusy = true;
  if (overviewAt) await refreshDinners().catch((e) => { if (e.status === 401) signedOut = true; }); // the first time, start() has just loaded them
  if (seq !== overviewSeq) return;
  const ids = dinners.map((d) => d.id);
  const worker = async () => {
    while (i < ids.length && !signedOut) {
      const id = ids[i++], stamp = ++fetchStamp;
      try { keepBookings(id, await api(`/api/admin/dinners/${id}/bookings`), stamp); }
      catch (e) { if (e.status === 401) signedOut = true; else failed++; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, ids.length) }, worker));
  if (seq !== overviewSeq) return;
  overviewBusy = false;
  if (signedOut) return start();
  overviewAt = Date.now();
  overviewFailed = failed;
  for (const id of overview.keys()) if (!dinners.some((d) => d.id === id)) overview.delete(id);
  drawOverviewViews();
}
// One request at a time; an answer is dropped if the album's own list (drawGuestPhotos) has counted since it started.
function loadPhotoCount() {
  return (photoReq ??= (async () => {
    const seq = ++photoSeq;
    try {
      const g = await api("/api/admin/guest-photos");
      if (seq !== photoSeq) return;
      photosPending = g.enabled ? g.dinners.reduce((n, d) => n + d.pending, 0) : 0;
      photosFailed = false;
    } catch (e) {
      if (seq !== photoSeq) return;
      if (e.status === 401) return start();
      photosFailed = true;
    } finally { if (seq === photoSeq) photoReq = null; }
    drawOverviewViews();
  })());
}
function drawOverviewViews() {
  const v = viewName();
  if (BOOKING_VIEWS.includes(v)) drawBookings(); else drawCounts(); // both redraw the dinner page's header and tabs
  if (v === "today") drawToday();
  else if (v === "dinners") drawDinners();
  if ($("#finder").open) drawFinder();
}
// Checks that didn't answer: Today and Dinners say so, with a retry, instead of "all caught up".
function failedNote() {
  const parts = [...(overviewFailed ? [`bookings for ${plural(overviewFailed, "dinner")}`] : []), ...(photosFailed ? ["guest photos"] : [])];
  return parts.length ? `<p class="form-error" role="alert">Couldn’t check ${parts.join(" or ")}, so this may be incomplete.
    <button type="button" class="link" data-overview-retry data-fk="ov-retry">Try again</button></p>` : "";
}

// Everything that needs the host, across dinners, in date order: an exact address to add, then each booking the
// dinner's Guests tab lists under Needs you, then guest photos waiting for review.
function todayTasks() {
  const out = [];
  for (const d of dinners) {
    const b = bookingsFor(d.id);
    if (!b) continue;
    const a = attentionOf(b);
    if (a.address) out.push(addressTask(d, b, a, true));
    for (const x of a.list) out.push(bookingTask(x, d, true));
  }
  if (photosPending) out.push({ title: `${photosPending} guest ${photosPending === 1 ? "photo" : "photos"} to review`,
    detail: "Guests added them through their dinner’s album link. Guests see only the photos you approve.",
    action: `<a class="btn btn-sm" href="#album">Review photos</a>` });
  return out;
}
const who = (x, d, withDinner) => `${esc(x.booker.name || "A booking")} · ${seatsWord(x.seats)}${withDinner ? ` · ${esc(dateLabel(d) + dinnerRef(d))}` : ""} · ${x.reference}`;
// A refund due can be marked right here; anything else opens the booking.
const openBtn = (x, d, cls, label) => `<button type="button" class="${cls}" data-open="${x.id}" data-dinner="${d.id}" data-fk="ao-${x.id}">${label}</button>`;
const bookingTask = (x, d, withDinner) => ({ title: taskTitle(x), detail: who(x, d, withDinner),
  action: dueOf(x) ? `<div class="task-acts">${markBtn(x, d.id, "mt")}${openBtn(x, d, "link", "Open booking")}</div>` : openBtn(x, d, "btn btn-sm", "Open booking") });
const addressTask = (d, b, a, withDinner) => ({ title: "Add the exact address",
  detail: `${withDinner ? `${esc(dateLabel(d) + dinnerRef(d))} · ` : ""}${a.reminders ? `${a.reminders} ${a.reminders === 1 ? "reminder waits" : "reminders wait"} for it` : `${seatsWord(b.confirmedSeats)} confirmed. Reminders wait for it`}.`,
  action: `<button type="button" class="btn btn-sm" data-fix="address" data-dinner="${d.id}" data-fk="fix-${d.id}">Add address</button>` });
const taskLi = (t) => `<li class="task"><span class="dot" aria-hidden="true"></span>
  <div class="task-text"><h3 class="task-h">${esc(t.title)}</h3><p class="task-who">${t.detail}</p></div>${t.action}</li>`;

// Counts: the Today badge (everything that needs the host) and the dinner's Guests tab.
function drawCounts() {
  const n = todayTasks().length;
  for (const el of $$("[data-attn]")) {
    el.hidden = !n;
    el.innerHTML = `<span class="count" aria-hidden="true">${n}</span><span class="visually-hidden">, ${n} ${n === 1 ? "needs" : "need"} you</span>`;
  }
  const shown = bookings?.dinnerId === selectedId;
  $("#bookings-count").hidden = !shown;
  if (shown) $("#bookings-count").textContent = bookings.confirmedSeats;
  if (route().page === "dinner" && !$("#dash").hidden) drawDinnerPage();
}

// Redraws keep keyboard focus on the same control (matched by its data attributes or link).
function focusKey(el) {
  if (el?.matches?.("h1, h2")) return el.id ? `#${el.id}` : el.tagName.toLowerCase();
  for (const a of ["data-fk", "data-jump", "data-new-dinner", "href"]) if (el?.hasAttribute?.(a)) return `[${a}="${el.getAttribute(a)}"]`;
  return null;
}
function redraw(el, html) {
  const k = el.contains(document.activeElement) ? focusKey(document.activeElement) : null;
  el.innerHTML = html;
  if (k) el.querySelector(k)?.focus({ preventScroll: true });
}

const WORDS = ["Nothing", "One thing", "Two things", "Three things", "Four things", "Five things", "Six things", "Seven things", "Eight things", "Nine things"];
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
function drawToday() {
  const el = $("#view-today"), h = +hourNow.format(new Date());
  const hello = `${h < 12 ? "Good morning" : h < 17 ? "Good afternoon" : "Good evening"}${hostName ? `, ${esc(hostName)}` : ""}.`;
  const head = (lede, newBtn = true) => `<header class="today-head"><div><p class="eyebrow">${dubai.date(new Date().toISOString())}</p>
    <h1 class="h1" tabindex="-1">${hello}</h1><p class="lede">${lede}</p></div>
    ${newBtn ? `<button type="button" class="btn btn-quiet hide-phone" data-new-dinner>${PLUS} New dinner</button>` : ""}</header>`;
  if (!dinners.length) {
    return redraw(el, `${head("Welcome to your host desk. This is where each dinner comes together, from the first booking to the last photo.", false)}
      <section class="card welcome" aria-labelledby="w-h"><h2 class="h2" id="w-h">Set your first table</h2>
        <ol class="steps"><li><span><b>Create the dinner</b><span>Date, seats, price and the area guests will see.</span></span></li>
          <li><span><b>Add the menu</b><span>A sample is fine. Mark it confirmed closer to the night.</span></span></li>
          <li><span><b>Publish</b><span>It appears on the site, and bookings start arriving here.</span></span></li></ol>
        <p class="welcome-cta"><button type="button" class="btn" data-new-dinner>${PLUS} Create a dinner</button></p></section>`);
  }
  const loaded = dinners.every((d) => bookingsFor(d.id)) || (overviewAt && !overviewBusy);
  const tasks = todayTasks(), next = nextDinner(), n = tasks.length;
  const note = failedNote();
  const nextLine = next ? ` Next up: ${esc(dubai.date(next.startsAt))}.` : " No dinners coming up.";
  const lede = !loaded ? `Checking your dinners…${nextLine}`
    : n ? `<button type="button" class="jump" data-jump="needs-h">${WORDS[n] ?? `${n} things`} ${n === 1 ? "needs" : "need"} you${DOWN}</button>${nextLine}`
    : note ? `Some checks didn’t finish.${nextLine}`
    : next?.status === "draft" ? `Your ${esc(dubai.date(next.startsAt))} dinner is a draft. Guests can book once you publish it.` : `Nothing needs you right now.${nextLine}`;
  const others = upcomingDinners().filter((d) => d !== next), last = dinners.filter(past).at(-1);
  redraw(el, `${head(lede)}
    ${next ? nextCard(next) : ""}
    <div class="today-grid">
      <section aria-labelledby="needs-h">
        <div class="section-head"><h2 class="h2" id="needs-h" tabindex="-1">Needs you</h2><span>${n ? `<span class="muted">${plural(n, "thing")}</span> ` : ""}<button type="button" class="link" data-overview-retry data-fk="refresh">Refresh</button></span></div>
        ${note}
        ${n ? `<ul class="tasks">${tasks.map(taskLi).join("")}</ul>`
          : note ? "" : loaded ? `<div class="calm">${CHECK}<div><h3>You’re all caught up</h3><p>Refunds to sort out, missing addresses and guest photos show up here when they need you.</p></div></div>`
          : `<p class="muted" role="status">Checking every dinner…</p>`}
      </section>
      <div class="today-side">
        ${others.length ? `<section aria-labelledby="up-h"><div class="section-head"><h2 class="h2" id="up-h">Coming up</h2><a class="link" href="#dinners">All dinners</a></div>
          <div class="card rows">${others.map(dinnerRow).join("")}</div></section>` : ""}
        ${last ? lastCard(last) : ""}
      </div>
    </div>`);
}

function nextCard(d) {
  const b = bookingsFor(d.id);
  const holds = b?.bookings.filter((x) => x.booking === "held" && Date.parse(x.holdExpiresAt) > Date.now()).map((x) => x.holdExpiresAt).sort() ?? [];
  const open = b ? Math.max(d.capacity - b.confirmedSeats - b.heldSeats, 0) : 0;
  return `<section class="tonight" aria-labelledby="next-h">
    <div class="tonight-info"><p class="eyebrow">${d.status === "published" ? "Next dinner" : "Next dinner · draft, not on the site yet"} · ${esc(when(d).toLowerCase())}</p>
      <h2 class="tonight-date" id="next-h">${esc(dubai.date(d.startsAt))}</h2>
      <p class="tonight-meta">${shortTime.format(new Date(d.startsAt))} · ${esc(d.venue || "No venue yet")} · ${aed(d.priceFils)} a seat${esc(dinnerRef(d))}</p></div>
    <div class="tonight-actions">${d.status === "published"
      ? `<a class="btn" href="${dinnerHash(d.id, "bookings")}">Guest list</a><a class="btn btn-quiet" href="${dinnerHash(d.id, "kitchen")}">Kitchen</a><a class="btn btn-quiet hide-phone" href="${dinnerHash(d.id, "details")}">Details</a>`
      : `<a class="btn" href="${dinnerHash(d.id, "details")}">Finish and publish</a><a class="btn btn-quiet" href="${dinnerHash(d.id, "menu")}">Menu</a>`}</div>
    <div class="seats-figure">${b ? `
      <p class="seats-count"><strong>${b.confirmedSeats}</strong><span>of ${d.capacity} seats confirmed</span></p>
      ${seatProgress(d.capacity, b.confirmedSeats)}
      <p class="seats-status">${b.heldSeats} on hold · ${open} available</p>
      ${holds.length ? `<p class="hold-expiry">Next hold expires at ${dubai.time(holds[0])}</p>` : ""}`
      : `<p class="muted" role="status">${overviewFailed && !overviewBusy ? "Seats couldn’t be loaded" : "Loading seats…"}</p>`}</div></section>`;
}

function dinnerRow(d) {
  const b = bookingsFor(d.id), n = b ? attentionOf(b).total : 0, gone = past(d);
  const tab = n ? "bookings" : d.status === "draft" && !gone ? "details" : gone ? "feedback" : "bookings";
  const fill = b && d.capacity ? Math.round((Math.min(b.confirmedSeats, d.capacity) / d.capacity) * 100) : 0;
  const end = n ? `<span class="count" aria-hidden="true">${n}</span><span class="visually-hidden">${n} ${n === 1 ? "needs" : "need"} you</span>`
    : d.status === "draft" && !gone ? statusPill(d)
    : b ? `<span class="muted row-note">${gone ? `${b.confirmedSeats} confirmed` : `${Math.max(d.capacity - b.confirmedSeats - b.heldSeats, 0)} open`}</span>` : "";
  return `<a class="dinner-row" href="${dinnerHash(d.id, tab)}">
    <span class="cal" aria-hidden="true"><b>${calDay.format(new Date(d.startsAt))}</b><small>${calMonth.format(new Date(d.startsAt))}</small></span>
    <span class="row-main"><span class="row-title">${esc(dateLong(d))}</span>
      <span class="row-meta">${shortTime.format(new Date(d.startsAt))} · ${esc(d.venue || "No venue yet")}${esc(dinnerRef(d))}${b ? ` · ${b.confirmedSeats} of ${d.capacity} confirmed` : ""}</span>
      ${b ? `<span class="mini-bar" aria-hidden="true"><i style="width:${fill}%"></i></span>` : ""}</span>
    <span class="row-end">${end}</span></a>`;
}

function lastCard(d) {
  const b = bookingsFor(d.id), got = b?.bookings.filter((x) => x.feedback) ?? [];
  const avg = got.length ? (got.reduce((n, x) => n + x.feedback.rating, 0) / got.length).toFixed(1) : null;
  return `<section aria-labelledby="last-h"><div class="section-head"><h2 class="h2" id="last-h">Last dinner</h2><a class="link" href="#dinners">Past dinners</a></div>
    <div class="card rows">${dinnerRow(d)}
      <div class="last-facts"><a href="${dinnerHash(d.id, "feedback")}"><span class="label">Feedback</span>
          <span class="last-num">${avg ? `${avg} <span class="stars" aria-hidden="true">★</span>` : "—"}</span><span class="muted">${b ? plural(got.length, "response") : ""}</span></a>
        <a href="${dinnerHash(d.id, "cash")}"><span class="label">Dinner cash</span><span class="last-num last-link">See the balance</span></a></div></div></section>`;
}

function drawDinners() {
  const up = upcomingDinners(), pub = up.filter((d) => d.status === "published"), drafts = up.filter((d) => d.status !== "published");
  const gone = dinners.filter(past).reverse();
  const group = (title, list, id) => list.length ? `<section class="group" aria-labelledby="${id}"><h2 class="label" id="${id}">${title}</h2>
    <div class="card rows">${list.map(dinnerRow).join("")}</div></section>` : "";
  redraw($("#view-dinners"), `<header class="list-head"><div><h1 class="h1" tabindex="-1">Dinners</h1>
      <p class="lede">${plural(pub.length, "dinner")} coming up${drafts.length ? `, ${plural(drafts.length, "draft")}` : ""}.</p></div>
      <button type="button" class="btn" data-new-dinner>${PLUS} New dinner</button></header>
    ${failedNote()}
    ${dinners.length ? group("Coming up", pub, "g-up") + group("Drafts", drafts, "g-drafts") + group("Past", gone, "g-past")
      : `<p class="empty">No dinners yet. Create one to get started.</p>`}`);
}

const ICON = (d) => `<svg class="ico" viewBox="0 0 24 24" aria-hidden="true">${d}</svg>`;
const PLUS = ICON('<path d="M12 5v14M5 12h14"/>'), DOWN = ICON('<path d="M12 5v14m-6-6 6 6 6-6"/>'), CHECK = ICON('<path d="M5 12.5 10 17.5 19.5 7"/>');

// ---- Dinner details ----
// Unsaved edits are kept per dinner ("new" for an unsaved one), so switching dinners or views never discards them.
const detailDrafts = new Map();
const detailBase = new Map(); // dinner id → the updatedAt those edits started from; the server refuses an older one
let newDinnerId = crypto.randomUUID(); // names the unsaved dinner, so saving again after a lost answer can't add it twice
const savedNew = new Map(); // save token (kept in the unsaved dinner's history entry) → the dinner it created
let savingDinner = false;
const draftKey = () => selectedId ?? "new";

function renderDetails() {
  const d = selected(), form = $("#editor"), draft = detailDrafts.get(draftKey());
  $("#edit-error").textContent = $("#edit-ok").textContent = "";
  $("#editor-title").textContent = d ? "Dinner details" : "New dinner";
  const v = draft ?? {
    date: d ? dubai.ymd(d.startsAt) : "", time: d ? dubai.hm(d.startsAt) : "19:30", venue: d?.venue ?? "", address: d?.address ?? "",
    capacity: d?.capacity ?? "", price: d ? String(d.priceFils / 100) : "", arrivalDetails: d?.arrivalDetails ?? "",
  };
  for (const [k, val] of Object.entries(v)) form[k].value = val;
  $("#edit-draft").hidden = !draft;
  $("#edit-reload").hidden = true;
  $("#publish").hidden = !d;
  $("#delete-dinner").hidden = d?.status !== "draft";
  $("#publish").textContent = d?.status === "published" ? "Unpublish" : "Publish";
  // One filled button: Publish while it's a draft, Save once it's published (or before it exists).
  $("#publish").classList.toggle("btn-quiet", d?.status === "published");
  $("#save").classList.toggle("btn-quiet", d?.status === "draft");
}

$("#editor").addEventListener("input", () => {
  if (selectedId && !detailDrafts.has(selectedId)) detailBase.set(selectedId, selected().updatedAt);
  detailDrafts.set(draftKey(), Object.fromEntries(new FormData($("#editor"))));
  $("#edit-draft").hidden = false;
});

// Saves a dinner. When it has confirmed bookings and is being moved or unpublished, the server asks first (needsConfirm).
async function sendDinner(path, method, body) {
  const send = (b) => api(path, { method, body: JSON.stringify(b) });
  try { return await send(body); } catch (e) {
    if (!e.needsConfirm) throw e;
    if (!confirm(`${e.message}\n\nSave this change?`)) throw Object.assign(new Error("Not saved. Your edits are still here."), { status: 409 });
    return send({ ...body, confirmed: true });
  }
}
$("#editor").addEventListener("submit", (e) => {
  e.preventDefault();
  if (!e.target.reportValidity()) return;
  const body = Object.fromEntries(new FormData(e.target));
  const id = selectedId;
  act(id, () => id
    ? sendDinner(`/api/admin/dinners/${id}`, "PUT", { ...body, updatedAt: baseOf(id) }).then((saved) => [saved, "Saved."])
    : sendDinner("/api/admin/dinners", "POST", { ...body, id: newDinnerId }).then((saved) => [saved, "Saved as a draft. Add the menu next, then publish it here when it’s ready for guests."]));
});

// Publish / unpublish sends the form's current values, so unsaved edits are saved together with the
// status change and the published version is always what the host sees on screen.
$("#publish").onclick = () => {
  const form = $("#editor");
  if (!form.reportValidity()) return;
  const d = selected(), published = d.status !== "published";
  if (published && menuDrafts.get(d.id)?.dirty) { $("#edit-ok").textContent = ""; $("#edit-error").textContent = "This dinner’s menu has unsaved changes. Save them in the Menu tab first, then publish."; return; }
  const body = { published, dinner: Object.fromEntries(new FormData(form)), updatedAt: baseOf(d.id) };
  act(d.id, () => sendDinner(`/api/admin/dinners/${d.id}/publish`, "POST", body)
    .then((saved) => [saved, published ? "Saved and published. Guests can now see this dinner." : "Saved and unpublished. This dinner is now a draft."]));
};

const baseOf = (id) => detailBase.get(id) ?? dinners.find((d) => d.id === id)?.updatedAt;
// Our own save moves the dinner's version: unsaved edits in its other form (details or menu) carry on from it.
function moveBase(id, from, to) {
  if (detailBase.get(id) === from) detailBase.set(id, to);
  const m = menuDrafts.get(id);
  if (m?.base === from) m.base = to;
}
// Someone else changed the dinner: drop these edits and show it as it is now.
$("#edit-reload").onclick = async () => {
  detailDrafts.delete(selectedId); detailBase.delete(selectedId);
  try { await refreshDinners(); renderDetails(); } catch (e) { $("#edit-error").textContent = e.message; }
};
$("#delete-dinner").onclick = async () => {
  const d = selected();
  if (savingDinner || !confirm(`Delete this draft?\n\n${dinnerLabel(d)}\n\nIts menu and expenses are deleted too. This can’t be undone.`)) return;
  savingDinner = true;
  lockDinner(true);
  let error = "";
  try { await api(`/api/admin/dinners/${d.id}`, { method: "DELETE" }); } catch (e) {
    if (e.status === 401) { savingDinner = false; lockDinner(false); return start(); }
    error = e.status ? e.message : LOST;
  }
  savingDinner = false;
  lockDinner(false);
  if (error) { $("#edit-error").textContent = error; return; }
  dinnersStamp++;
  dinners = dinners.filter((x) => x.id !== d.id);
  detailDrafts.delete(d.id); detailBase.delete(d.id); menuDrafts.delete(d.id); overview.delete(d.id);
  selectedId = nextDinner()?.id ?? dinners.at(-1)?.id ?? null; selectionVersion++; remember(); renderSelected();
  location.hash = "#dinners";
  toast("Draft deleted.");
};
const LOST = "The connection dropped before the answer came back. Check it, then try again. Trying again is safe.";

// While Save, Publish or Unpublish is in flight, the editor fields, New dinner and moving to another dinner are locked
// (selectDinner refuses), so nothing the host does can be overwritten by the response. The response is applied to the
// dinner it belongs to (no full reload: other dinners, menu drafts and the album are untouched).
async function act(id, request) {
  if (savingDinner) return;
  savingDinner = true;
  $("#edit-error").textContent = "";
  $("#edit-ok").textContent = "Saving…";
  lockDinner(true);
  const token = !id && route().page === "dinner" && !route().id ? Date.now() : null;
  if (token) history.replaceState({ newDinner: token }, "");
  try {
    const [saved, msg] = await request();
    if (token) savedNew.set(token, saved.id);
    dinnersStamp++;
    if (!id) newDinnerId = crypto.randomUUID();
    else moveBase(id, dinners.find((x) => x.id === id)?.updatedAt, saved.updatedAt);
    const i = dinners.findIndex((x) => x.id === saved.id);
    if (i >= 0) dinners[i] = { ...dinners[i], ...saved };
    else dinners.push({ ...saved, menu: [], menuConfirmed: false });
    dinners.sort((a, b) => a.startsAt.localeCompare(b.startsAt));
    detailDrafts.delete(id ?? "new"); detailBase.delete(id);
    if (!id) {
      selectedId = saved.id; selectionVersion++; remember(); renderMenu(selected());
      // Still on the unsaved dinner: it's the same page, now saved (not a new arrival). Elsewhere, the host stays put.
      if (location.hash.startsWith("#dinner/new/")) { lastShown = `dinner/${saved.id}`; history.replaceState(null, "", dinnerHash(saved.id, "details")); }
    } else if (selectedId === saved.id) menuLabelNote();
    renderDetails();
    $("#edit-ok").textContent = msg;
    if ($("#view-details").hidden) toast(msg);
    // Never show the old capacity or price again: drop this dinner's bookings (and answers already on their way) and
    // its cash, then reload the visible view. Away from the dinner's page, its overview entry reloads on its own.
    if (bookings?.dinnerId === saved.id) { bookings = null; bookingsReq++; }
    overview.delete(saved.id); bookingsFloor.set(saved.id, ++fetchStamp);
    if (cash?.dinnerId === saved.id) cash = null;
    if (route().page === "dinner") { drawDinnerPage(); setTitle(); }
    loadView();
    if (route().page !== "dinner") refreshBookings(saved.id);
  } catch (err) {
    $("#edit-ok").textContent = "";
    if (err.status === 401) return start();
    const message = err.status ? err.message : LOST;
    $("#edit-error").textContent = message; // the host's edits stay in the form
    $("#edit-reload").hidden = !err.stale;
    if ($("#view-details").hidden) toast(`The dinner wasn’t saved: ${message} Your edits are still in Details.`);
  } finally {
    savingDinner = false;
    lockDinner(false);
  }
}
function lockDinner(on) {
  for (const s of ["#editor-fields", "#save", "#publish", "#delete-dinner"]) $(s).disabled = on;
  for (const b of $$("[data-new-dinner]")) b.disabled = on;
  $("#dinner-page").classList.toggle("is-locked", on);
}

// ---- Bookings, kitchen and feedback (Tickets 06 and 10) ----
let bookings = null;        // { dinnerId, capacity, confirmedSeats, heldSeats, bookings: [...] } for the selected dinner
let bookingsReq = 0;
let bookingsError = null;
const openRows = new Set(); // booking ids the host has expanded on this dinner; kept across refreshes
let foundId = null;         // the booking last opened from a task or Find, marked until the dinner changes
const BOOKING = { confirmed: "Confirmed", held: "Held", released: "Released", expired: "Hold expired", cancelled: "Cancelled" };
const PAYMENT = { paid: "Paid", processing: "Processing", awaiting: "Awaiting payment", failed: "Payment failed",
  cancelled: "Cancelled", none: "No payment yet", refund_needed: "Refund due", paid_extra_refund: "Paid · refund due",
  refund_due: "Refund due", refunded: "Refunded" }; // due: the host sends it in Ziina
const PAY_TONE = { paid: "ok", processing: "wait", awaiting: "wait", failed: "bad", cancelled: "off", none: "off", refund_needed: "wait", paid_extra_refund: "wait", refund_due: "wait", refunded: "ok" };
const BOOK_TONE = { confirmed: "ok", held: "wait", released: "off", expired: "off", cancelled: "off" };

async function loadBookings() {
  const id = selectedId, req = ++bookingsReq, stamp = ++fetchStamp;
  if (!id) return drawBookings();
  try {
    const data = await api(`/api/admin/dinners/${id}/bookings`);
    const kept = keepBookings(id, data, stamp); // a newer answer (or an edit) may already have superseded this one
    if (id !== selectedId) return kept && drawOverviewViews();
    if (req !== bookingsReq) { if (kept) drawBookings(); return; } // a newer request for this dinner will finish the job
    bookingsError = null;
    drawBookings();
    if (pendingOpen?.dinnerId === id) openBooking(pendingOpen.id); // after a refresh: missing now means not in the list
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

// The same lists as checkout (src/worker.js is the authority).
const OTHER_DIET = "Other (add a note)";
const ALLERGENS = ["Nuts", "Dairy", "Gluten", "Shellfish", "Egg", "Sesame"];
const DIETS = ["No restriction", "Vegetarian", "Vegan", "Pescatarian", "Halal only", OTHER_DIET];
const DELETED = `<span class="muted">Deleted after 90 days</span>`;
const dietCell = (g) => (g.deleted ? DELETED : g.diet === OTHER_DIET ? `<strong>Other:</strong> ${esc(g.notes) || `<span class="muted">no note</span>`}` : esc(g.diet));
const tag = (tone, text) => `<span class="pill pill-${tone}">${esc(text)}</span>`;
// Checkout has six tick boxes and a note for the rest, so a note can hold an allergy: never read "None" beside one.
const allergyList = (g) => g.deleted ? DELETED : g.allergies.length ? `<span>${g.allergies.map((a) => `<span class="allergen">${esc(a)}</span>`).join(" ")}</span>` : g.notes ? `<strong>None ticked, read the note</strong>` : `<span class="muted">None</span>`;
const seatsWord = (n) => `${n} ${n === 1 ? "seat" : "seats"}`;

// What needs the host on a dinner. `list`: bookings with something to do (the Worker's attention: a refund to send).
// `address`: an upcoming dinner with confirmed guests and no exact address (reminders wait for it; `reminders` of them
// are already due). The count is what the host can act on.
function attentionOf(b) {
  const d = dinners.find((x) => x.id === b.dinnerId);
  const reminders = b.remindersOnHold ?? 0;
  const address = reminders > 0 || (!!d && !d.address?.trim() && !past(d) && b.confirmedSeats > 0);
  const list = b.bookings.filter((x) => x.attention);
  return { list, reminders, address, total: list.length + (address ? 1 : 0) };
}

// Draws only the visible bookings-based view. The open rows and the focused control survive the redraw.
function drawBookings() {
  drawCounts();
  const v = viewName();
  if (!BOOKING_VIEWS.includes(v)) return;
  const el = $(`#${v}-body`), d = selected();
  const fk = document.activeElement?.closest?.(`#${v}-body`) ? document.activeElement.dataset.fk : null;
  const failed = bookingsError
    ? `<div class="load-fail" role="alert"><p class="form-error">${bookings ? "The latest bookings couldn’t be loaded; showing what was loaded before." : "Bookings couldn’t be loaded."} (${esc(bookingsError)})</p>
       <button type="button" class="btn btn-quiet" data-retry-bookings data-fk="retry">Try again</button></div>` : "";
  if (!d) el.innerHTML = `<p class="fine">Save the new dinner first. Its bookings appear here.</p>`;
  else if (bookings?.dinnerId !== d.id) el.innerHTML = failed || `<p class="muted" role="status">Loading bookings…</p>`;
  else el.innerHTML = failed + { bookings: (b) => handleHtml(b) + bookingsHtml(b), kitchen: kitchenHtml, feedback: feedbackHtml }[v](bookings);
  if (fk) el.querySelector(`[data-fk="${fk}"]`)?.focus({ preventScroll: true });
}

// ---- Find a booking: any booking on any dinner, by name, email, guest name or reference ----
// Searches the bookings already loaded for every dinner (the overview). A full reference (AB- and 8 characters) also
// asks the server, which knows bookings no list shows (an expired or released hold) and explains each one.
let pendingOpen = null;     // { id, dinnerId }: open this booking once its dinner's bookings are drawn
let finderHits = [], finderIndex = 0, finderSeq = 0, finderRef = null; // finderRef: { ref, state: "busy"|"done"|"error", hits, message }
// The 8 characters after an optional "AB-" (or "AB"): "AB-AB123456" and "AB123456" are both ab123456.
const refHex = (q) => q.match(/^(?:ab-?)?([0-9a-f]{8})$/i)?.[1].toLowerCase() ?? null;
const hitWhere = (h) => { const d = dinners.find((x) => x.id === h.dinnerId); return d ? dinnerLabel(d) : "a dinner that no longer exists"; };

function openFinder() {
  if ($("#dash").hidden) return;
  const f = $("#finder");
  $("#finder-input").value = "";
  finderIndex = 0; finderRef = null; finderSeq++;
  drawFinder();
  if (!f.open) f.showModal();
  $("#finder-input").focus();
  loadOverview();
}

function drawFinder() {
  const raw = $("#finder-input").value.trim(), q = raw.toLowerCase(), hex = refHex(raw);
  // Upcoming dinners first (soonest first), then past ones (latest first).
  const order = [...upcomingDinners(), ...dinners.filter(past).reverse()];
  const all = order.flatMap((d) => (bookingsFor(d.id)?.bookings ?? []).map((x) => ({ d, x })));
  const match = ({ x }) => [x.booker.name, x.booker.email, x.reference, ...x.guests.map((g) => g.name)]
    .some((s) => s && s.toLowerCase().includes(q)) || (q.length >= 4 && x.reference.toLowerCase().slice(3).startsWith(q.replace(/^ab-/, "")));
  const local = q ? all.filter(match) : all.filter(({ d, x }) => !past(d) && x.booking !== "cancelled");
  // A listed booking the server found but this page hasn't loaded yet (booked a moment ago) is offered as well.
  const extra = (finderRef?.ref === hex && finderRef.hits ? finderRef.hits : [])
    .filter((h) => h.listed && !local.some(({ x }) => x.id === h.id) && dinners.some((d) => d.id === h.dinnerId))
    .map((h) => ({ d: dinners.find((d) => d.id === h.dinnerId), x: null, h }));
  const total = local.length + extra.length;
  finderHits = [...local, ...extra].slice(0, 30);
  finderIndex = Math.min(finderIndex, Math.max(0, finderHits.length - 1));
  // The input keeps focus; aria-activedescendant tells assistive technology which option is highlighted.
  $("#finder-results").innerHTML = finderHits.map(({ d, x, h }, i) => `<li role="option" id="hit-${i}" aria-selected="${i === finderIndex}" data-hit="${i}">
      <b>${esc((x ? x.booker.name : h.bookerName) || "Guest details not entered yet")}</b><span class="ref">${esc(x ? x.reference : h.reference)}</span>
      <small>${esc(dateLabel(d) + dinnerRef(d))} · ${seatsWord(x ? x.seats : h.seats)}</small><small>${esc(x ? BOOKING[x.booking] : BOOKING[h.status] ?? h.status)}</small></li>`).join("");
  const input = $("#finder-input");
  input.setAttribute("aria-expanded", String(finderHits.length > 0));
  if (finderHits.length) { input.setAttribute("aria-activedescendant", `hit-${finderIndex}`); $(`#hit-${finderIndex}`).scrollIntoView({ block: "nearest" }); }
  else input.removeAttribute("aria-activedescendant");
  const failed = hex && finderRef?.ref === hex && finderRef.state === "error";
  // Server answers about bookings no list shows: explained, not offered.
  const unlisted = finderRef?.ref === hex && finderRef.hits ? finderRef.hits.filter((h) => !h.listed) : [];
  $("#finder-more").innerHTML = unlisted.map((h) => `<p><strong>${esc(h.reference)}</strong> · ${esc(h.bookerName || "Guest details not entered yet")} · ${seatsWord(h.seats)} · ${esc(hitWhere(h))}<br>
      ${tag(BOOK_TONE[h.status] ?? "off", h.status === "expired" ? `Hold expired ${dubai.date(h.holdExpiresAt)}, ${dubai.time(h.holdExpiresAt)}` : h.status === "released" ? "Hold released" : BOOKING[h.status] ?? h.status)}
      ${tag(PAY_TONE[h.payment] ?? "off", h.payment === "none" ? "No payment made" : PAYMENT[h.payment] ?? h.payment)}<br>
      <span class="fine">${["none", "failed", "cancelled"].includes(h.payment) ? "Not in a booking list: no payment was made and no seats are held, so there is nothing to do."
        : "Not in a booking list: no seats are held and the payment hasn’t completed. If it completes, the booking is confirmed if its seats are still free; otherwise a refund is due."}</span></p>`).join("")
    + (failed ? `<p class="form-error">${esc(finderRef.message)}</p>` : "")
    + (overviewFailed ? `<p class="form-error">Bookings for ${plural(overviewFailed, "dinner")} couldn’t be loaded, so this search may miss some. <button type="button" class="link" data-overview-retry>Try again</button></p>` : "");
  const loading = overviewBusy && !overviewAt;
  const status = finderHits.length ? `${plural(total, "booking")}${q ? "" : " coming up"}${total > finderHits.length ? `, first ${finderHits.length} shown` : ""}.${matchMedia("(hover: hover)").matches ? " Use the arrow keys, then Enter." : ""}`
    : loading ? "Loading bookings…"
    : hex && finderRef?.ref === hex && finderRef.state === "busy" ? `Looking for ${raw.toUpperCase()}…`
    : failed ? `${raw.toUpperCase()} couldn’t be checked. Press Enter to try again.`
    : unlisted.length ? `${raw.toUpperCase()} isn’t in any booking list.`
    : hex && finderRef?.ref === hex && finderRef.state === "done" ? `No booking has the reference ${raw.toUpperCase()}. Check it with the guest.`
    : q ? `No booking matches “${raw}”.` : "No bookings coming up yet.";
  if ($("#finder-status").textContent !== status) $("#finder-status").textContent = status;
}

// A full reference that no loaded booking has: ask the server (only the newest question's answer is used).
async function finderLookup() {
  const hex = refHex($("#finder-input").value.trim());
  if (!hex || (finderRef?.ref === hex && finderRef.state !== "error")) return; // a failed lookup may be asked again
  const seq = ++finderSeq;
  finderRef = { ref: hex, state: "busy" };
  drawFinder();
  try {
    const hits = await api(`/api/admin/bookings?ref=${encodeURIComponent(`AB-${hex.toUpperCase()}`)}`); // the Worker strips one "AB-"
    if (hits.some((h) => !dinners.some((d) => d.id === h.dinnerId))) await refreshDinners(); // a dinner added since this page loaded
    if (seq !== finderSeq) return;
    finderRef = { ref: hex, state: "done", hits };
  } catch (err) {
    if (seq !== finderSeq) return;
    if (err.status === 401) { $("#finder").close(); return start(); }
    finderRef = { ref: hex, state: "error", message: err.status ? err.message : "The search couldn’t reach the server. Try again." };
  }
  drawFinder();
}

function pickHit(i) {
  const hit = finderHits[i];
  if (!hit) return;
  $("#finder").close();
  if (!goToBooking({ id: hit.x?.id ?? hit.h.id, dinnerId: hit.d.id })) toast(SAVING_NOTE);
}
$("#finder-results").addEventListener("click", (e) => { const o = e.target.closest("[data-hit]"); if (o) pickHit(Number(o.dataset.hit)); });
$("#finder-form").addEventListener("submit", (e) => { e.preventDefault(); finderHits.length ? pickHit(finderIndex) : finderLookup(); });
$("#finder-input").addEventListener("input", () => { finderIndex = 0; drawFinder(); finderLookup(); });
$("#finder-input").addEventListener("keydown", (e) => {
  if (!["ArrowDown", "ArrowUp"].includes(e.key) || !finderHits.length) return;
  e.preventDefault();
  finderIndex = (finderIndex + (e.key === "ArrowDown" ? 1 : -1) + finderHits.length) % finderHits.length;
  drawFinder();
});
$("#finder").addEventListener("click", (e) => { if (e.target === $("#finder") || e.target.id === "finder-close") $("#finder").close(); }); // backdrop, Close
document.addEventListener("keydown", (e) => {
  const typing = e.target.closest?.("input, textarea, select, [contenteditable]");
  if (!typing && !$("#dash").hidden && !$("#finder").open && (e.key === "/" || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k"))) {
    e.preventDefault();
    openFinder();
  }
});

// Selects the booking's dinner, shows its Guests tab and opens the row (now, or when its list arrives).
function goToBooking(h) {
  if (h.dinnerId !== selectedId && !selectDinner(h.dinnerId)) return false;
  pendingOpen = { id: h.id, dinnerId: h.dinnerId };
  const target = dinnerHash(h.dinnerId, "bookings");
  if (location.hash !== target) location.hash = target; // showView draws and loads; loadBookings opens it
  else if (bookings?.dinnerId === h.dinnerId && $(`#b-${h.id}`)) openBooking(h.id);
  else loadBookings(); // not drawn (yet): open it when the refreshed list arrives
  return true;
}
function openBooking(id) {
  pendingOpen = null;
  const el = $(`#b-${id}`);
  if (!el) return toast("That booking isn’t in this dinner’s list any more. Refresh, then search again.");
  for (const f of $$(".booking.found")) f.classList.remove("found");
  el.open = true;
  openRows.add(id);
  foundId = id;
  el.classList.add("found");
  el.scrollIntoView({ block: "start" });
  el.querySelector("summary").focus({ preventScroll: true });
}

// Buttons anywhere on the desk.
document.addEventListener("click", (e) => {
  const t = e.target.closest("button, a");
  if (!t) return;
  const ds = t.dataset;
  if (ds.open) { if (!goToBooking({ id: ds.open, dinnerId: ds.dinner ?? selectedId })) toast(SAVING_NOTE); }
  else if (ds.fix) {
    // A dinner task: show that dinner's Details with the field to fix focused.
    const id = ds.dinner ?? selectedId;
    if (id !== selectedId && !selectDinner(id)) return toast(SAVING_NOTE);
    pendingFocus = ds.fix;
    if (location.hash !== dinnerHash(id, "details")) location.hash = dinnerHash(id, "details");
    else showView();
  }
  else if ("find" in ds) openFinder();
  else if ("newDinner" in ds) newDinner();
  else if (ds.themeSet) setTheme(ds.themeSet);
  else if ("themeCycle" in ds) setTheme(THEMES[(THEMES.indexOf(document.documentElement.dataset.pref) + 1) % 3]);
  else if (ds.jump) { const h = document.getElementById(ds.jump); h.scrollIntoView({ block: "start" }); h.focus({ preventScroll: true }); }
  else if ("overviewRetry" in ds) { loadOverview(true); loadPhotoCount(); }
  else if ("print" in ds) print();
});
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && $(".acct").open) { $(".acct").open = false; $(".acct summary").focus(); } });

function bookingRow(x) {
  const name = x.booker.name || "Guest details not entered yet";
  const until = x.booking === "held" ? ` until ${dubai.time(x.holdExpiresAt)}` : "";
  const guests = x.guests.length
    ? x.guests.map((g) => `${esc(g.name)}${g.notes ? ` <span class="g-alg" title="${esc(g.notes)}">Note</span>` : ""}${g.allergies.length ? ` <span class="g-alg" title="Allergies: ${esc(g.allergies.join(", "))}">${esc(g.allergies.join(", "))}</span>` : ""}`).join(" · ")
    : `<span class="muted">Not entered yet</span>`;
  return `<details class="booking${x.attention ? " needs" : ""}${x.id === foundId ? " found" : ""}" id="b-${x.id}" data-id="${x.id}"${openRows.has(x.id) ? " open" : ""}>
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
      ${x.cancellation ? `<p class="cancel-note">Cancelled by ${x.cancellation.by === "host" ? "the host" : `${esc(x.booker.name || "the guest")} through Manage Booking`} on ${dubai.date(x.cancellation.at)} at ${dubai.time(x.cancellation.at)}.
        ${seatsWord(x.cancellation.seatsReleased)} released to sale.
        ${x.cancellation.refund ? `Refund ${aed(x.cancellation.refund.amountFils)}: ${REFUND_WORD[x.cancellation.refund.status]}${x.cancellation.refund.status === "completed" && x.cancellation.refund.completedAt ? ` on ${dubai.date(x.cancellation.refund.completedAt)}` : ""}${x.test ? " (test booking, no money moves)" : ""}.${x.cancellation.refund.status === "completed" ? ` ${REFUND_EMAIL[x.cancellation.refund.email] ?? REFUND_EMAIL.none}` : ""}`
          : "No refund record was found for this cancellation."}</p>` : ""}
      ${x.extraRefunded ? `<p class="cancel-note">${x.extraRefunded === 1 ? "A late or extra payment was" : `${x.extraRefunded} late or extra payments were`} marked as refunded.</p>` : ""}
      <p class="fine">Reference <strong>${x.reference}</strong> · booked by ${esc(x.booker.name || "—")} · ${esc(x.booker.email || "no email yet")} · ${esc(x.booker.phone || "no phone yet")}</p>
      ${x.canEdit && !edits.has(x.id) ? `<p class="noshow"><button type="button" class="link" data-edit-booking="${x.id}" data-fk="ed-${x.id}">Correct details</button>
        <button type="button" class="link" data-resend="${x.id}" data-fk="rs-${x.id}">Send confirmation again</button></p>` : ""}
      ${edits.has(x.id) ? editForm(x) : ""}
      ${hostCancelHtml(x)}${noShowHtml(x)}${x.feedback ? feedbackItem(x) : x.feedbackEmail ? `<p class="fine">Feedback email ${FEEDBACK_EMAIL[x.feedbackEmail]}; no response yet.</p>` : ""}
      ${edits.has(x.id) ? "" : x.guests.length ? `<table class="guests">
        <thead><tr><th scope="col">Seat</th><th scope="col">Guest</th><th scope="col">Allergies</th><th scope="col">Dietary preference</th><th scope="col">Notes</th></tr></thead>
        <tbody>${x.guests.map((g) => ({ ...g, deleted: x.detailsDeleted })).map((g) => `<tr>
          <td data-l="Seat">${g.seat}</td><td data-l="Guest"><strong>${esc(g.name)}</strong></td>
          <td data-l="Allergies">${allergyList(g)}</td><td data-l="Diet">${dietCell(g)}</td>
          <td data-l="Notes">${esc(g.notes) || `<span class="muted">—</span>`}</td></tr>`).join("")}</tbody>
      </table>` : `<p class="fine">Guest names, allergies and dietary preferences arrive when the booker completes the guest details.</p>`}
    </div>
  </details>${dueBar(x)}`;
}

// Correcting a confirmed booking's details for a guest. What the host types is kept here (booking id → values), so a refresh
// of the list never loses it.
const edits = new Map(); // { dinnerId, booker, guests, busy, error }
function editForm(x) {
  const e = edits.get(x.id), fk = (k) => `data-fk="ef-${x.id}-${k}"`;
  const field = (label, name, v, extra = "", k = name) => `<label class="field">${label}<input name="${name}" value="${esc(v)}" ${fk(k)} ${extra}></label>`;
  return `<form class="edit-booking" data-edit-form="${x.id}" novalidate><fieldset${e.busy ? " disabled" : ""}><legend class="label">Correct details</legend>
    ${field("Booked by", "bookerName", e.booker.name, 'maxlength="100" required')}
    <div class="row2">${field("Email", "bookerEmail", e.booker.email, 'type="email" maxlength="254" required')}${field("Mobile", "bookerPhone", e.booker.phone, 'type="tel" maxlength="30" required')}</div>
    <p class="fine">Changing the email sends the confirmation, with the private booking link, to the new address, and links already sent stop working.</p>
    ${e.guests.map((g, i) => `<fieldset class="edit-guest" data-seat="${i}"><legend>Seat ${i + 1}</legend>
      ${field("Guest name", "name", g.name, 'maxlength="100" required', `n${i}`)}
      <div class="edit-chips" role="group" aria-label="Allergies, seat ${i + 1}">${ALLERGENS.map((a) => `<label class="check"><input type="checkbox" name="allergy" value="${a}" ${fk(`a${i}${a}`)}${g.allergies.includes(a) ? " checked" : ""}> ${a}</label>`).join("")}</div>
      <div class="row2"><label class="field">Diet<select name="diet" ${fk(`d${i}`)}>${DIETS.map((d) => `<option${d === g.diet ? " selected" : ""}>${d}</option>`).join("")}</select></label>
      ${field("Note for the kitchen", "notes", g.notes, 'maxlength="300"', `o${i}`)}</div></fieldset>`).join("")}
    <p class="form-error" role="alert">${esc(e.error)}</p>
    <div class="form-actions"><button class="btn btn-sm" ${fk("save")}>${e.busy ? "Saving…" : "Save details"}</button><button type="button" class="link" data-edit-cancel="${x.id}">Don’t save</button></div></fieldset></form>`;
}
document.addEventListener("input", (ev) => {
  const form = ev.target.closest("[data-edit-form]");
  if (!form) return;
  const e = edits.get(form.dataset.editForm), v = (n) => form.elements[n].value;
  e.booker = { name: v("bookerName"), email: v("bookerEmail"), phone: v("bookerPhone") };
  e.guests = [...form.querySelectorAll("[data-seat]")].map((s) => ({ name: s.querySelector("[name=name]").value, diet: s.querySelector("[name=diet]").value,
    notes: s.querySelector("[name=notes]").value, allergies: [...s.querySelectorAll("[name=allergy]:checked")].map((c) => c.value) }));
});
document.addEventListener("click", async (ev) => {
  const ds = ev.target.dataset ?? {}, x = bookings?.bookings.find((b) => b.id === (ds.editBooking ?? ds.editCancel ?? ds.resend));
  if (!x) return;
  if (ds.editBooking) {
    edits.set(x.id, { dinnerId: selectedId, error: "", booker: { name: x.booker.name ?? "", email: x.booker.email ?? "", phone: x.booker.phone ?? "" },
      guests: Array.from({ length: x.seats }, (_, i) => ({ name: "", allergies: [], diet: DIETS[0], notes: "", ...x.guests[i] })) });
    drawBookings();
    return $(`[data-edit-form="${x.id}"] input`)?.focus();
  }
  if (ds.editCancel) { edits.delete(x.id); drawBookings(); return $(`[data-edit-booking="${x.id}"]`)?.focus(); }
  if (!confirm(`Send the confirmation email again?\n\n${x.booker.name || "Guest"} · ${x.booker.email || "no email"}\n${x.reference}`)) return;
  const dinnerId = selectedId;
  ev.target.disabled = true;
  try {
    await api(`/api/admin/dinners/${dinnerId}/bookings/${x.id}/resend`, { method: "POST" });
    toast(`Confirmation sent to ${x.booker.email}.`);
  } catch (err) {
    if (err.status === 401) return start();
    toast(err.status ? err.message : "We couldn’t reach the server. Check your connection and try again.");
  }
  ev.target.disabled = false;
  if (dinnerId === selectedId) loadBookings();
});
document.addEventListener("submit", async (ev) => {
  const form = ev.target.closest("[data-edit-form]");
  if (!form) return;
  ev.preventDefault();
  const id = form.dataset.editForm, e = edits.get(id);
  if (e.busy || !form.reportValidity()) return;
  Object.assign(e, { busy: true, error: "" });
  drawBookings();
  try {
    const out = await api(`/api/admin/dinners/${e.dinnerId}/bookings/${id}/details`, { method: "PUT", body: JSON.stringify({ booker: e.booker, guests: e.guests }) });
    edits.delete(id);
    toast(!out.email ? "Details saved." : out.email === "sent" ? "Details saved, and the confirmation was sent to the new address."
      : "Details saved, but the confirmation couldn’t be sent to the new address just now.");
    if (e.dinnerId === selectedId) await loadBookings(); else refreshBookings(e.dinnerId);
    $(`[data-edit-booking="${id}"]`)?.focus({ preventScroll: true });
  } catch (err) {
    if (err.status === 401) { e.busy = false; return start(); }
    Object.assign(e, { busy: false, error: err.status ? err.message : LOST });
    drawBookings();
  }
});

// Guests: one line of seats, then the list. Bookings that need the host stay marked in the list.
function bookingsHtml(b) {
  const anyTest = b.bookings.some((x) => x.test);
  const open = Math.max(b.capacity - b.confirmedSeats - b.heldSeats, 0);
  // Active bookings first; cancelled ones in their own group so they can't be mistaken for guests who are coming.
  const active = b.bookings.filter((x) => x.booking !== "cancelled"), gone = b.bookings.filter((x) => x.booking === "cancelled");
  const cols = `<div class="b-cols" aria-hidden="true"><span>Booked by</span><span>Seats</span><span class="b-guests">Guests</span><span>Booking</span><span>Payment</span><span></span></div>`;
  return `
    <h3 class="label sub-head">All bookings</h3>
    <p class="seat-line"><strong>${b.confirmedSeats}</strong> of ${b.capacity} confirmed · <strong>${b.heldSeats}</strong> held · <strong>${open}</strong> open</p>
    ${active.length ? `<div class="card b-list">${cols}${active.map(bookingRow).join("")}</div>` : `<p class="empty">No bookings yet. Confirmed bookings and guests in checkout appear here as soon as they reserve.</p>`}
    ${gone.length ? `<h3 class="label sub-head">Cancelled <span class="count count-quiet">${gone.length}</span></h3><div class="card b-list b-gone">${gone.map(bookingRow).join("")}</div>` : ""}
    ${anyTest ? `<p class="fine b-test">Bookings marked “test” are practice bookings. No money moves, but marking a cancelled one as refunded still sends its email.</p>` : ""}`;
}

// What needs the host on this dinner, at the top of Guests: each task is the issue, the booking (or dinner) it belongs
// to, and the next step. The full explanation is in the booking's details. Nothing to handle: nothing shown.
function taskTitle(x) {
  if (x.payment === "refund_due") return `Refund due · ${aed(x.cancellation.refund.amountFils)}`;
  if (x.refundsNeeded) return `Refund due · ${aed(x.refundsNeededFils)} · ${x.booking === "confirmed" || x.booking === "cancelled" ? "guest paid twice" : "paid, but not booked"}`;
  if (x.booking === "cancelled" && !x.cancellation?.refund) return "Check whether a refund is owed";
  if (x.missedEmail) return "A guest hasn’t got their email";
  return "Needs a look";
}
function handleHtml(b) {
  const a = attentionOf(b), d = selected();
  const todo = [...(a.address ? [addressTask(d, b, a, false)] : []), ...a.list.map((x) => bookingTask(x, d, false))];
  return `${todo.length ? `<h3 class="label sub-head">Needs you <span class="count">${todo.length}</span></h3><ul class="tasks">${todo.map(taskLi).join("")}</ul>` : ""}`;
}

// ---------- Dinner cash (Ticket 11) ----------
// Captured sales, completed refunds, expenses and the balance, all computed by the server from Neon. The host adds,
// corrects and removes expense lines here; every save answers with the fresh summary.
// Ordering: refreshes and saves can answer out of order. Each summary carries cashVersion (bumped by every expense
// write), and each request a start number, so a summary older than the one shown (lower version, or the same version
// from an earlier request) is ignored. Unsaved edits live in `cashDrafts` per row, so a redraw after another row's save
// keeps them.
let cash = null, cashSeq = 0, cashShownSeq = 0, cashOld = false; // cashOld: the last refresh failed
const cashDrafts = new Map(); // "<dinner>/<expense id or new>" → { description, amount, error, key (new only) }
const cashSaving = new Set(); // the same keys, while their save is in flight
const cashKey = (eid) => `${selectedId}/${eid ?? "new"}`;

function applyCash(dinnerId, data, seq) {
  if (dinnerId !== selectedId) return;
  const shown = cash?.dinnerId === dinnerId ? cash : null;
  if (shown && (data.cashVersion < shown.cashVersion || (data.cashVersion === shown.cashVersion && seq < cashShownSeq))) return;
  cash = { dinnerId, ...data };
  cashOld = false;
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
    if (id !== selectedId) return;
    if (err.status === 401) return start();
    if (cash?.dinnerId === id) { cashOld = true; return drawCash(); } // keep the summary already shown, and say so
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
    l.refunds.due.count && `${money(l.refunds.due.fils)} in ${count(l.refunds.due.count, "refund due", "refunds due")}`,
    l.owedBack.count && `${money(l.owedBack.fils)} in ${count(l.owedBack.count, "late or extra payment", "late or extra payments")} to refund`,
  ].filter(Boolean);
  const testRefunds = ["completed", "due"].filter((s) => t.refunds[s].count)
    .map((s) => `${money(t.refunds[s].fils)} ${s}`).join(", ");
  const testLine = t.payments || testRefunds
    ? `<p class="fine cash-test">Not counted (test activity): ${money(t.capturedFils)} in ${count(t.payments, "test payment", "test payments")}${testRefunds ? `; test refunds: ${testRefunds}` : ""}.</p>` : "";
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
  el.innerHTML = `${cashOld ? `<p class="form-error" role="alert">The latest figures couldn’t be loaded; showing the ones from before. <button type="button" class="link" data-retry-cash>Try again</button></p>` : ""}
    <div class="cash-col">
      <dl class="cash-sum" aria-label="Summary">
        <div><dt>Price per seat</dt><dd>${money(c.priceFils)}${booked.length ? `<small>Booked at ${booked.map((p) => `${money(p.unitPriceFils)} (${count(p.seats, "seat", "seats")})`).join(", ")}</small>` : ""}</dd></div>
        <div><dt>Captured sales</dt><dd>${money(l.capturedFils)}<small>${count(l.payments, "payment", "payments")}</small></dd></div>
        <div><dt>Completed refunds</dt><dd>${money(-l.refunds.completed.fils)}${l.refunds.completed.count ? `<small>${count(l.refunds.completed.count, "refund", "refunds")}</small>` : ""}</dd></div>
        <div><dt>Expenses</dt><dd>${money(-l.expensesFils)}${c.expenses.length ? `<small>${count(c.expenses.length, "line", "lines")}</small>` : ""}</dd></div>
        <div class="cash-total"><dt>Dinner balance</dt><dd>${money(l.balanceFils)}</dd></div>
      </dl>
      ${notDeducted.length ? `<p class="cash-note">Not deducted yet: ${notDeducted.join("; ")}. A refund is deducted once you mark it as refunded.</p>` : ""}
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

// ---------- Cancelling for a guest, and refunds sent by hand ----------
// The host sends the refund in Ziina, then marks it here. Both buttons ask first, and the server ignores a repeat.
// A redraw rebuilds the buttons, so what is in flight or failed is kept here: booking id → { act, busy, error }.
const hostActs = new Map();
const hostActState = (x, act) => {
  const s = hostActs.get(x.id);
  if (s?.act !== act) return { off: "", error: "" };
  return { off: s.busy ? " disabled" : "", error: s.error ? ` <span class="form-error" role="alert">${esc(s.error)}</span>` : "" };
};
const REFUND_WORD = { due: "due", completed: "refunded" };
const REFUND_EMAIL = { sent: "The guest was emailed.", sending: "The email to the guest isn’t confirmed yet.",
  failed: "The email to the guest couldn’t be confirmed, so please contact them.", none: "No refund email to the guest is recorded." };
// The refund to send now: a cancellation's first, then late or extra payments (the guest isn't emailed about those).
const dueOf = (x) => x.payment === "refund_due" ? { act: "refunded", fils: x.cancellation.refund.amountFils, test: x.test, after: "The guest gets an email." }
  : x.refundsNeeded ? { act: "extra-refunded", fils: x.refundsNeededFils, test: x.refundsNeededTest, after: "The guest isn’t emailed, so please let them know." } : null;
// Shown in the Needs you lists ("mt") and under the booking's row, open or closed ("mr").
const markBtn = (x, dinnerId, k) => { const { act } = dueOf(x), s = hostActState(x, act);
  return `<button type="button" class="btn btn-sm" data-host-act="${act}" data-booking="${x.id}" data-dinner="${dinnerId}" data-fk="${k}-${x.id}"${s.off}>Mark as refunded</button>${s.error}`; };
const dueBar = (x) => { const due = dueOf(x); return !due ? "" : `<div class="due-bar">${markBtn(x, selectedId, "mr")}
  <span class="fine">${due.test ? "Test booking: nothing to send in Ziina." : `After you’ve sent ${aed(due.fils)} in Ziina.`} ${due.after}</span></div>`; };
function hostCancelHtml(x) {
  const cancelling = hostActState(x, "cancel");
  if (x.canCancel) return `<p class="noshow"><button type="button" class="link" data-host-act="cancel" data-booking="${x.id}" data-dinner="${selectedId}" data-fk="hc-${x.id}"${cancelling.off}>Cancel booking</button>${cancelling.error}
    <span class="fine">For a guest who has asked you. Releases the seats and leaves you a refund to send. The guest isn’t emailed until you mark it.</span></p>`;
  return "";
}
document.addEventListener("click", async (e) => {
  const act = e.target.dataset?.hostAct;
  if (!act || hostActs.get(e.target.dataset.booking)?.busy) return; // the same button can be on screen twice
  const btn = e.target, dinnerId = btn.dataset.dinner, id = btn.dataset.booking, x = bookingsFor(dinnerId)?.bookings.find((b) => b.id === id);
  if (!x) return;
  const who = `${x.booker.name || "Guest"} · ${x.reference}`, due = dueOf(x), extra = act === "extra-refunded";
  if (act !== "cancel" && due?.act !== act) return;
  if (!confirm(act === "cancel"
    ? `Cancel this booking?\n\n${who}\n${seatsWord(x.seats)}\n\nThe seats go back on sale and a refund becomes due. The guest isn’t told now, so please let them know yourself. They get an email once you mark the refund.\n\nThis can’t be undone.`
    : `${due.test ? "Mark this test booking as refunded? There is nothing to send in Ziina." : "Have you sent this refund in Ziina?"}\n\n${who}\n${aed(due.fils)}${extra && x.refundsNeeded > 1 ? ` in ${x.refundsNeeded} payments` : ""}\n\n${extra ? "The guest isn’t emailed, so please let them know. This can’t be undone." : "Marking it as refunded emails the guest and can’t be undone."}`)) return;
  hostActs.set(id, { act, busy: true });
  btn.disabled = true;
  btn.parentElement.querySelector(".form-error")?.remove();
  try {
    await api(`/api/admin/dinners/${dinnerId}/bookings/${id}/${act}`, { method: "POST", ...(extra ? { body: JSON.stringify({ payments: x.refundsNeededIds }) } : {}) });
    hostActs.delete(id);
    toast(act === "cancel" ? "Booking cancelled. The refund is now due." : "Marked as refunded.");
    if (dinnerId !== selectedId || viewName() === "today") {
      await loadOverview(true);
      return $("#needs-h")?.focus({ preventScroll: true }); // the button is gone
    }
    await loadBookings(); // read after the write, as for a no-show
    $(`#b-${id} summary`)?.focus({ preventScroll: true }); // the button is gone; stay on its booking
  } catch (err) {
    hostActs.delete(id);
    if (err.status === 401) return start();
    const error = err.status ? err.message : "We couldn’t reach the server. Try again; repeating it is safe.";
    hostActs.set(id, { act, error });
    drawOverviewViews(); // shows it beside the button, whichever copy of the list is on screen
    const now = $$(`[data-host-act="${act}"][data-booking="${id}"]`).find((el) => el.checkVisibility());
    if (!now) toast(`${who}: ${error}`); // another page or dinner, or its row is closed
    else if (document.activeElement === document.body) now.focus({ preventScroll: true });
  }
});

// ---------- Feedback and no-shows (Ticket 10) ----------
const FEEDBACK_EMAIL = { sending: "is being sent", sent: "sent", failed: "could not be confirmed" };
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
    <p class="fine">Mark a no-show from the booking in Guests, after the dinner has started.</p>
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
  const guests = confirmed.flatMap((x) => x.guests.map((g, i) => ({ ...g, party: i === 0, deleted: x.detailsDeleted, note: g.diet === OTHER_DIET ? "" : g.notes })));
  const notes = guests.some((g) => g.note), noted = guests.filter((g) => g.notes).length, deleted = guests.some((g) => g.deleted);
  const seats = confirmed.reduce((n, x) => n + x.seats, 0);
  const tally = (list) => Object.entries(list.reduce((m, k) => (m[k] = (m[k] ?? 0) + 1, m), {})).sort((a, c) => c[1] - a[1]);
  const allergies = tally(guests.flatMap((g) => g.allergies));
  const diets = tally(guests.map((g) => (g.diet === OTHER_DIET ? "Other (see notes)" : g.diet)).filter((x) => x !== "No restriction"));
  const chips = (t, empty) => t.length ? t.map(([k, n]) => `<li><strong>${n}</strong> ${esc(k)}</li>`).join("") : `<li class="tally-none">${empty}</li>`;
  const readNotes = noted ? `<li class="tally-note">${plural(noted, "guest")} left a note. Read ${noted === 1 ? "it" : "them"} below: a note can hold an allergy.</li>` : "";
  return `
    <dl class="brief">
      <div><dt>Covers</dt><dd><strong>${seats}</strong> confirmed${b.heldSeats ? ` <span class="muted">· ${b.heldSeats} on hold not counted</span>` : ""}</dd></div>
      <div><dt>Allergies</dt><dd><ul class="tally">${chips(allergies, deleted ? "Deleted after 90 days" : noted ? "None ticked" : "None declared")}${readNotes}</ul></dd></div>
      <div><dt>Diets</dt><dd><ul class="tally">${chips(diets, deleted ? "Deleted after 90 days" : "No restrictions")}</ul></dd></div>
    </dl>
    ${guests.length < seats ? `<p class="fine">${seats - guests.length} confirmed ${seats - guests.length === 1 ? "seat has" : "seats have"} no guest details.</p>` : ""}
    ${guests.length ? `<table class="guests kitchen">
      <thead><tr><th scope="col">Guest</th><th scope="col">Allergies</th><th scope="col">Dietary preference</th>${notes ? `<th scope="col">Notes</th>` : ""}</tr></thead>
      <tbody>${guests.map((g) => `<tr class="${[(g.allergies.length || g.notes) && "has-allergy", g.party && "party"].filter(Boolean).join(" ")}">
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
  if (!menuDrafts.get(d.id)?.dirty && !menuSaving.has(d.id)) menuDrafts.set(d.id, { dinnerId: d.id, items: d.menu.map((m) => ({ ...m })), confirmed: d.menuConfirmed, base: d.updatedAt });
  menuDraft = menuDrafts.get(d.id);
  drawMenuRows();
}

function menuEdited() {
  menuDraft.dirty = true;
  $("#menu-draft").hidden = false;
}
$("#menu-reload").onclick = async () => {
  const id = menuDraft.dinnerId;
  menuDrafts.delete(id); menuNotes.delete(id);
  await refreshDinners().catch((e) => menuNotes.set(id, { error: e.message }));
  renderMenu(selected());
};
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
  $("#menu-reload").hidden = saving || !note.stale;
  $("#menu-draft").hidden = !menuDraft.dirty;
  menuLabelNote();
}

$("#menu-rows").addEventListener("input", (e) => {
  const li = e.target.closest("li"), k = e.target.dataset.k;
  if (li && k) { menuDraft.items[+li.dataset.i][k] = e.target.value; menuEdited(); }
});
$("#menu-rows").addEventListener("click", (e) => {
  const act = e.target.dataset.act, li = e.target.closest("li");
  if (!act || !li) return;
  const i = +li.dataset.i, items = menuDraft.items;
  if (act === "remove") items.splice(i, 1);
  else { const j = act === "up" ? i - 1 : i + 1; [items[i], items[j]] = [items[j], items[i]]; }
  menuEdited();
  drawMenuRows();
  // Keep keyboard focus with the moved row, on the row that took the removed one's place, or on Add a dish.
  if (!items.length) return $("#menu-add").focus();
  const target = act === "remove" ? Math.min(i, items.length - 1) : act === "up" ? i - 1 : i + 1;
  $(`#menu-rows li[data-i="${target}"] [data-act="${act}"]:not(:disabled), #menu-rows li[data-i="${target}"] input`)?.focus();
});
$("#menu-add").onclick = () => {
  menuDraft.items.push({ course: "", name: "", description: "" });
  menuEdited();
  drawMenuRows();
  $(`#menu-rows li:last-child [data-k="name"]`).focus();
};
$("#menu-confirmed").onchange = (e) => { menuDraft.confirmed = e.target.checked; menuEdited(); menuLabelNote(); };

$("#menu-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const id = menuDraft.dinnerId;
  if (!e.target.reportValidity() || menuSaving.has(id)) return;
  const body = JSON.stringify({ confirmed: menuDraft.confirmed, items: menuDraft.items, updatedAt: menuDraft.base });
  menuSaving.add(id);
  menuNotes.delete(id);
  drawMenuRows();
  try {
    const saved = await api(`/api/admin/dinners/${id}/menu`, { method: "PUT", body });
    const d = dinners.find((x) => x.id === id);
    dinnersStamp++;
    moveBase(id, d.updatedAt, saved.updatedAt);
    Object.assign(d, { menu: saved.menu, menuConfirmed: saved.menuConfirmed, updatedAt: saved.updatedAt });
    menuNotes.set(id, { ok: saved.menu.length
      ? `Menu saved: ${saved.menu.length} ${saved.menu.length === 1 ? "dish" : "dishes"}${saved.menuConfirmed ? ", confirmed" : ", shown as a sample"}.`
      : "Menu saved with no dishes." });
    menuSaving.delete(id);
    menuDrafts.delete(id); // the saved menu becomes the starting point
    if (selectedId === id) renderMenu(d); // only the dinner the save belongs to shows its result
  } catch (err) {
    menuSaving.delete(id);
    if (err.status === 401) return start();
    menuNotes.set(id, { error: err.status ? err.message : LOST, stale: err.stale });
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

  $("#album-draft").hidden = !albumEdited();
  const used = new Set(albumDraft.map((p) => p.file));
  $("#library").innerHTML = album.library.filter((l) => !used.has(l.file)).map((l) => `<li>
      <button type="button" data-file="${l.file}" ${n >= album.max ? "disabled" : ""}><img src="${l.path}-480.webp" alt=""><span>Add ${l.file.toUpperCase()}${l.showsPeople ? " · people" : ""}</span></button>
    </li>`).join("") || `<li class="fine">Every supplied photo is in the album.</li>`;
}

const albumEdited = () => !!album && (JSON.stringify(albumDraft) !== JSON.stringify(album.album) || JSON.stringify(permDraft) !== JSON.stringify(album.permissions));
// One handler for album rows and fixed photos: text inputs, Published and permission checkboxes.
$("#album-fields").addEventListener("input", (e) => {
  const perm = e.target.dataset.perm;
  if (perm) { permDraft[perm] = e.target.checked; drawAlbum(); return $(`[data-perm="${perm}"]`)?.focus(); }
  const li = e.target.closest("#album-rows li[data-i]"), k = e.target.dataset.k;
  if (!li || !k) return;
  albumDraft[+li.dataset.i][k] = e.target.type === "checkbox" ? e.target.checked : e.target.value;
  $("#album-draft").hidden = !albumEdited();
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
    $("#album-ok").textContent = `Album saved. ${shown} of ${albumDraft.length} ${albumDraft.length === 1 ? "photo is" : "photos are"} shown in the Photo Album.`;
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
// "Supplied photos" filter: shown read-only here with its existing permissions, and edited in Public Photo Album below.
let gp = null; // last /api/admin/guest-photos answer
const GP_STATUS = { pending: "Awaiting review", approved: "In the album", rejected: "Not added", removed: "Taken out of the album" };
const gpDinner = (id) => gp?.dinners.find((d) => d.id === id);
const gpBase = (d) => `${dateLabel(d)} · ${d.venue || "No venue"}`;
const gpLabel = (d) => gpBase(d) + (gp.dinners.filter((x) => gpBase(x) === gpBase(d)).length > 1 ? ` · ref ${d.id.slice(0, 6).toUpperCase()}` : "");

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
  if (gp.enabled) { photosPending = gp.dinners.reduce((n, x) => n + x.pending, 0); photosFailed = false; photoSeq++; photoReq = null; drawCounts(); } // every dinner is listed, whatever the filter
  $("#gp-status").disabled = false;
  const dinnerId = $("#gp-dinner").value, status = $("#gp-status").value, d = gpDinner(dinnerId), L = gp.limits;
  const photos = gp.photos.filter((p) => !status || p.status === status);
  $("#gp-status").disabled = !gp.enabled;
  // Album numbers: approved photos of each dinner in the order they were approved.
  const approvedOf = (id) => gp.photos.filter((p) => p.dinnerId === id && p.status === "approved").sort((a, b) => a.reviewedAt.localeCompare(b.reviewedAt));
  const number = (p) => approvedOf(p.dinnerId).indexOf(p) + 1;
  $("#gp-summary").textContent = !gp.enabled ? "Guest photo uploads are off on this site. Supplied photos are under the Dinner filter, and Public Photo Album below works as before."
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
  if (act === "withdraw" && !confirm("Record that the guest withdrew their permission for public use? This can’t be undone here.")) return;
  if (act === "withdraw") return gpSend(id, { action: "permissions", publicOk: false }, `[data-perm="peopleCleared"][data-id="${id}"]`);
  gpSend(id, { action: act, replace: $(`[data-swap="${id}"]`)?.value ?? null }, "#gp-list button");
});
$("#gp-list").addEventListener("change", (e) => {
  const c = e.target.closest("input[data-perm]");
  if (c) gpSend(c.dataset.id, { action: "permissions", [c.dataset.perm]: c.checked }, `[data-perm="${c.dataset.perm}"][data-id="${c.dataset.id}"]`);
});

// The supplied photography, under its existing permissions (Public Photo Album below is where those change).
async function drawSupplied(mine = gpRequest) {
  $("#gp-status").disabled = true;
  if (!album) await loadAlbum();
  if (!album || mine !== gpRequest) return;
  $("#gp-list").inert = false;
  $("#gp-summary").textContent = `${album.library.length} supplied photos. They belong to no single dinner, so they stay in this collection; edit them in Public Photo Album below.`;
  $("#gp-list").innerHTML = album.library.map((l) => `<li class="gp-card">
      <img src="${l.path}-480.webp" loading="lazy" alt="${esc(l.alt)}">
      <div><p class="album-status ${!l.showsPeople || album.permissions[l.file] ? "is-public" : "is-hidden"}">${l.file.toUpperCase()}</p>
        <p class="fine">${l.showsPeople ? (album.permissions[l.file] ? "Shows people · permission to publish confirmed" : "Shows people · permission not confirmed") : "No guests or team shown"}</p></div>
    </li>`).join("");
}

// Closing or reloading the tab with something typed and not saved: the browser asks first.
addEventListener("beforeunload", (e) => {
  if (detailDrafts.size || edits.size || cashDrafts.size || albumEdited() || [...menuDrafts.values()].some((m) => m.dirty)) e.preventDefault();
});

start();
