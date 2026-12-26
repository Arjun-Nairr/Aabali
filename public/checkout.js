// Checkout. Dinners come from /api/dinners (Neon). Continue on Seats creates a real 15-minute hold on the server;
// Guests saves the booker and one block per seat against that hold. Pay sends the buyer to Ziina's hosted checkout.
// While payments are off (/api/config) checkout says so at the start, before anyone types
// their details; the server refuses a payment either way.
const S = SITE;
let dinners = [];
const $ = (s) => document.querySelector(s);
// Must match the server's lists (src/worker.js), which are the authority.
const ALLERGENS = ["Nuts", "Dairy", "Gluten", "Shellfish", "Egg", "Sesame"];
const DIETS = ["No restriction", "Vegetarian", "Vegan", "Pescatarian", "Halal only", "Other (add a note)"];
const OTHER = DIETS.at(-1); // needs a note (the server refuses a blank one too)
const noteLabel = (other) => other ? `Diet note <span class="opt">required for Other</span>` : `Anything else <span class="opt">optional</span>`;
const EXPIRED_MSG = "Your 15-minute hold has ended and the seats were released. Your details are still filled in. Choose Hold seats again to continue.";

const wanted = new URLSearchParams(location.search).get("dinner");
const state = {
  step: 0,
  dinner: null, // set once dinners load
  qty: 1, // the party size the guest asked for; kept when they switch dinners
  guests: [], // kept across quantity changes and hold expiry so typed details aren't lost
  hold: null, // { id, token, dinnerId, seats, unitPriceFils, endsAt, dinner } — dinner is a snapshot taken when the hold succeeded
  list: "loading", // dinner list: "loading" | "ready" | "error"
  expired: false,
  busy: false,
  saved: null, // { booker, guests } exactly as the server stored them; Review renders only from this
};
// This tab's storage; checkout still works (without surviving a reload) where the browser blocks it.
const store = {
  get(k) { try { return JSON.parse(sessionStorage.getItem(k) || "null"); } catch { return null; } },
  set(k, v) { try { sessionStorage.setItem(k, JSON.stringify(v)); } catch {} },
};
// Tokens of this tab's holds, the newest last. Checkout makes each token before asking, so a hold whose answer was lost,
// or one on another date, is still released by the next one instead of keeping those seats from everyone.
let tokens = store.get("aabali.holds") ?? [];
const keepTokens = (list) => { tokens = list.slice(-10); store.set("aabali.holds", tokens); };
const newToken = () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(24)))).replace(/\+/g, "-").replace(/\//g, "_");
// What the guest has typed, kept in this tab only until the booking is settled (payment.js), so Back or a reload doesn't
// lose it. saved: the server has the same details.
function keepDraft(saved = false) {
  if (state.step === 1) saveGuests();
  const f = $("#co").elements;
  store.set("aabali.draft", { saved, guests: state.guests, booker: { name: f.bookerName.value, email: f.bookerEmail.value, phone: f.bookerPhone.value } });
}
function fillBooker(b) {
  const f = $("#co").elements;
  f.bookerName.value = b?.name ?? ""; f.bookerEmail.value = b?.email ?? ""; f.bookerPhone.value = b?.phone ?? "";
}
$("#co").addEventListener("input", () => { if (state.step === 1) keepDraft(); });
$("#co").addEventListener("change", () => { if (state.step === 1) keepDraft(); });
const toPayment = () => { location.replace(`payment.html?booking=${state.hold.id}`); return new Promise(() => {}); }; // stay locked while leaving
const holdLive = () => state.hold && !state.expired && Date.now() < state.hold.endsAt;
// Seats this buyer already holds on dinner d. Public availability counts them as taken, so add them back:
// a buyer holding the last 2 seats can still choose that dinner and up to 2 seats.
// state.dinner is null only on Seats when the guest's requested dinner was unavailable and they haven't chosen yet.
const ownSeats = (d) => (d && holdLive() && state.hold.dinnerId === d.id ? state.hold.seats : 0);
const available = (d) => (d ? d.seatsLeft + ownSeats(d) : 0);
const maxQty = () => Math.min(S.seatCap, available(state.dinner));
// The party fits the chosen dinner. If it doesn't, nothing is reduced for the guest: they choose fewer seats or
// another date.
const fits = () => !!state.dinner && state.qty <= maxQty();
const unitPrice = () => (!state.dinner ? 0 : holdLive() && state.hold.dinnerId === state.dinner.id ? state.hold.unitPriceFils : state.dinner.priceFils);
// Cancellation for a refund closes seven days before dinner (cancelBy in data.js; CANCEL_DAYS in src/worker.js).
const deadlineText = (iso, short = false) => {
  const by = cancelBy(iso);
  if (by <= Date.now()) return "Cancellation for a refund has closed: this dinner is less than seven days away.";
  const day = short ? new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Dubai", weekday: "short", day: "numeric", month: "short" }).format(by) : dubai.dateYear(by);
  return `Cancel for a refund until ${day}, ${dubai.time(by)} Dubai time.`;
};
const WORDS = ["", "One seat", "Two seats", "Three seats", "Four seats", "Five seats", "Six seats"];
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

$("#policy").textContent = S.cancellationPolicy;

async function api(path, { method = "GET", body } = {}) {
  const headers = { "content-type": "application/json" };
  if (state.hold) headers["x-hold-token"] = state.hold.token;
  const r = await fetch(path, { method, headers, body: body && JSON.stringify(body), signal: AbortSignal.timeout(30000) });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}

// Optional action renders a button inside the notice (e.g. resume a retained hold).
function notice(text, action) {
  const el = $("#notice");
  el.textContent = text ?? "";
  if (action) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "btn btn-accent btn-block notice-action";
    b.textContent = action.label;
    b.onclick = action.onClick;
    el.append(b);
  }
  el.hidden = !text;
  if (text) { el.focus({ preventScroll: true }); el.scrollIntoView({ block: "center", behavior: "instant" }); }
}

function dateDetail(d) {
  const own = ownSeats(d), n = available(d);
  return `${d.time} · ${own ? `${own} held for you · ${d.seatsLeft} more left` : !n ? "Sold out"
    : n < state.qty ? `only ${n} ${n === 1 ? "seat" : "seats"} left, fewer than your ${state.qty}` : `${d.seatsLeft} of ${d.capacity} seats left`}`;
}
const updateDateDetails = () => dinners.forEach((d) => { const el = document.querySelector(`[data-avail="${d.id}"]`); if (el) el.textContent = dateDetail(d); });

// A failed list request gets its own retryable state; Continue stays disabled until a list has loaded.
function renderDates() {
  if (state.list === "error") {
    $("#dates").innerHTML = `<p class="list-error" role="alert">We couldn’t load the dinner dates. Check your connection and try again.</p>
      <button type="button" class="btn btn-ghost" id="retry-dates">Try again</button>`;
    $("#retry-dates").onclick = () => busy(async () => { await refreshDinners(); if (state.list === "ready") $("#dates input:not(:disabled)")?.focus(); });
    return;
  }
  $("#dates").innerHTML = dinners
    .map((d) => {
      const sold = !available(d);
      return `<label class="date${sold ? " sold" : ""}">
        <input type="radio" name="dinner" value="${d.id}" ${d === state.dinner ? "checked" : ""} ${sold ? "disabled" : ""}>
        <span><strong>${d.date}</strong><small data-avail="${d.id}">${dateDetail(d)}</small></span>
        <span class="date-price">${sold ? "" : aed(d.priceFils)}</span>
      </label>`;
    })
    .join("");
}
$("#dates").addEventListener("change", (e) => {
  if (state.busy) return; // inputs are disabled while a hold is pending; belt and braces
  state.dinner = dinners.find((d) => d.id === e.target.value);
  render(); // the party size stays as asked; render says if it doesn't fit
  if (!$("#fit").hidden) $("#fit").scrollIntoView({ block: "nearest" });
});

$("#minus").onclick = () => { if (!state.busy) { state.qty = Math.max(1, state.qty - 1); render(); } };
$("#plus").onclick = () => { if (!state.busy && state.qty < maxQty()) { state.qty++; render(); } };
// The party doesn't fit: take the seats that are left on this date.
$("#fit").addEventListener("click", (e) => {
  if (!e.target.matches("[data-fit]") || state.busy) return;
  state.qty = maxQty();
  render();
  $("#next").focus();
});

// Fresh availability for Seats (after a refusal, when going back to Seats, or a retry). The current selection survives
// only if that dinner is still listed and bookable; otherwise nothing is selected and the guest chooses again —
// availability never swaps in a different dinner on its own.
async function refreshDinners() {
  try { dinners = await loadDinners(); state.list = "ready"; } catch (e) { console.error(e); state.list = "error"; }
  if (state.list === "ready") {
    state.dinner = dinners.find((d) => d.id === state.dinner?.id && available(d)) ?? null;
  }
  renderDates();
  return state.list === "ready";
}

function saveGuests() {
  document.querySelectorAll(".seat").forEach((el, i) => {
    state.guests[i] = {
      name: el.querySelector("[name=guestName]").value,
      allergies: [...el.querySelectorAll("[name=allergy]:checked")].map((c) => c.value),
      diet: el.querySelector("[name=diet]").value,
      notes: el.querySelector("[name=notes]").value,
      me: !!el.querySelector("[name=me]")?.checked,
    };
  });
}

function renderGuests() {
  const seats = state.hold.seats;
  $("#guests-title").innerHTML = `${WORDS[seats]} <em>at the table.</em>`;
  $("#table-label").textContent = `The table · ${seats} ${seats === 1 ? "seat" : "seats"}.`;
  $("#guests").innerHTML = Array.from({ length: seats }, (_, i) => {
    const g = state.guests[i] || { name: "", allergies: [], diet: DIETS[0], notes: "", me: false };
    const other = g.diet === OTHER;
    return `<fieldset class="seat">
      <legend><span class="seat-head"><h2><span class="seat-no">${String(i + 1).padStart(2, "0")}</span>
        <span class="seat-name${g.name.trim() ? "" : " empty"}">${esc(g.name.trim() || `Seat ${i + 1}`)}</span></h2>
        ${i === 0 ? `<label class="me"><input type="checkbox" name="me" ${g.me ? "checked" : ""}>This is me</label>` : ""}</span></legend>
      <label class="field">Guest name<input name="guestName" value="${esc(g.name)}" maxlength="100" required${g.me ? " readonly" : ""}></label>
      <fieldset class="chips"><legend>Allergies <span class="opt">tick all that apply</span></legend>
        ${ALLERGENS.map((a) => `<label class="chip"><input type="checkbox" name="allergy" value="${a}" ${g.allergies.includes(a) ? "checked" : ""}><span>${a}</span></label>`).join("")}
      </fieldset>
      <div class="co-row2">
        <label class="field">Diet<select name="diet">${DIETS.map((d) => `<option ${d === g.diet ? "selected" : ""}>${d}</option>`).join("")}</select></label>
        <label class="field${other ? " note-required" : ""}"><span data-note-label>${noteLabel(other)}</span><input name="notes" value="${esc(g.notes)}" maxlength="300" placeholder="Severity, other intolerances, a birthday"${other ? " required" : ""}></label>
      </div>
    </fieldset>`;
  }).join("");
}

// Seat 1 "This is me": copies the booker's name into the seat and keeps it in step while ticked.
function syncMe() {
  const me = $("#guests [name=me]");
  if (!me) return;
  const seat = me.closest(".seat"), name = seat.querySelector("[name=guestName]");
  name.readOnly = me.checked;
  if (me.checked) name.value = $("#co").elements.bookerName.value;
  showSeatName(seat);
}
function showSeatName(seat) {
  const v = seat.querySelector("[name=guestName]").value.trim(), el = seat.querySelector(".seat-name");
  el.textContent = v || `Seat ${[...document.querySelectorAll(".seat")].indexOf(seat) + 1}`;
  el.classList.toggle("empty", !v);
}
$("#guests").addEventListener("change", (e) => { if (e.target.name === "me") syncMe(); });
$("#guests").addEventListener("input", (e) => { if (e.target.name === "guestName") showSeatName(e.target.closest(".seat")); });
$("#co").elements.bookerName.addEventListener("input", syncMe);

// Other needs a note: the note field becomes required, and an empty one is reported for that guest by seat and name.
$("#guests").addEventListener("change", (e) => {
  if (e.target.name !== "diet") return;
  const seat = e.target.closest(".seat"), note = seat.querySelector("[name=notes]"), other = e.target.value === OTHER;
  note.required = other;
  seat.querySelector("[data-note-label]").innerHTML = noteLabel(other);
  note.closest("label").classList.toggle("note-required", other);
  note.setCustomValidity("");
});
$("#guests").addEventListener("input", (e) => { if (e.target.name === "notes") e.target.setCustomValidity(""); });
// The server's own rules (validateDetails in src/worker.js), so a mistake is reported at its field.
function checkFields() {
  const f = $("#co").elements, set = (el, bad, text) => el.setCustomValidity(bad ? text : "");
  set(f.bookerName, !f.bookerName.value.trim(), "Add your full name.");
  set(f.bookerEmail, !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(f.bookerEmail.value.trim()), "Add a valid email address, like name@example.com.");
  set(f.bookerPhone, (f.bookerPhone.value.match(/\p{Nd}/gu) ?? []).length < 6 || /\p{L}/u.test(f.bookerPhone.value), "Add a valid mobile number.");
  document.querySelectorAll(".seat [name=guestName]").forEach((el, i) => set(el, !el.value.trim(), `Add a name for seat ${i + 1}.`));
  checkDietNotes();
}
$("#co").addEventListener("input", (e) => e.target.setCustomValidity?.(""));
function checkDietNotes() {
  document.querySelectorAll(".seat").forEach((el, i) => {
    const note = el.querySelector("[name=notes]"), name = el.querySelector("[name=guestName]").value.trim();
    note.setCustomValidity(note.required && !note.value.trim()
      ? `Seat ${i + 1}${name ? ` (${name})` : ""}: add a note describing the diet for the kitchen.` : "");
  });
}
const dietText = (g) => (g.diet === OTHER ? `Other diet: ${g.notes}` : g.diet);

function renderReview() {
  const d = state.hold.dinner, { booker, guests } = state.saved;
  $("#rv-booker").innerHTML = [booker.name, booker.email, booker.phone].map(esc).join(" · ");
  $("#rv-guests").innerHTML = guests.map((g, i) => {
    const tags = [
      ...(g.allergies.length ? g.allergies.map((a) => `<span class="tag tag-alert">${esc(a)}</span>`) : [`<span class="tag">No allergies</span>`]),
      g.diet === OTHER ? `<span class="tag tag-note">${esc(dietText(g))}</span>` : g.diet !== DIETS[0] ? `<span class="tag">${esc(g.diet)}</span>` : "",
      g.notes && g.diet !== OTHER ? `<span class="tag tag-note">Note: ${esc(g.notes)}</span>` : "",
    ].join("");
    return `<li><strong>${String(i + 1).padStart(2, "0")} · ${esc(g.name)}</strong>
      <span class="visually-hidden">${g.allergies.length ? `Allergies: ${g.allergies.join(", ")}.` : "No allergies declared."}</span><span class="tags" aria-hidden="true">${tags}</span>
      ${g.diet !== DIETS[0] || g.notes ? `<span class="visually-hidden">${esc(g.diet === OTHER ? dietText(g) : [g.diet !== DIETS[0] ? g.diet : "", g.notes].filter(Boolean).join(". "))}</span>` : ""}</li>`;
  }).join("");
  $("#rv-deadline").textContent = deadlineText(d.startsAt);
}

// The dinner card (desktop) / strip (phone): what is held once a hold exists, otherwise the chosen date.
function renderDinner(d, seats) {
  const loading = state.list === "loading"; // the card and the deadline keep their places while the dates load
  $("#dinner-card").hidden = !d && !loading;
  if (!d) { $("#d-terms").textContent = ""; $("#bar-terms").hidden = true; return; }
  const when = new Date(d.startsAt);
  $("#d-day").textContent = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Dubai", day: "numeric" }).format(when);
  $("#d-date").textContent = dubai.dateYear(d.startsAt);
  $("#d-time").textContent = `${d.time}, Dubai`;
  $("#d-venue").textContent = d.venue;
  const seatText = `${seats} ${seats === 1 ? "seat" : "seats"}`;
  $("#d-seats").textContent = seatText;
  $("#d-short").textContent = `${d.time} · ${d.venue} · ${seatText}`;
  document.querySelector(".co-change").hidden = state.step === 0;
  $("#d-terms").textContent = state.step === 0 ? "" : deadlineText(d.startsAt);
  $("#bar-terms").hidden = state.step !== 2;
  $("#bar-terms").innerHTML = `${esc(deadlineText(d.startsAt, true))} <a href="#terms">Terms</a>`;
}

function render() {
  // Guests and Review show exactly what the server is holding: the dinner snapshot, seats and unit price from the hold.
  const held = state.step > 0 && state.hold ? state.hold : null;
  const d = held ? held.dinner : state.dinner;
  const seats = held ? held.seats : state.qty, price = held ? held.unitPriceFils : unitPrice(), total = price * seats;
  document.querySelectorAll("[data-panel]").forEach((p) => (p.hidden = +p.dataset.panel !== state.step));
  document.querySelectorAll("[data-step]").forEach((s) => +s.dataset.step === state.step ? s.setAttribute("aria-current", "step") : s.removeAttribute("aria-current"));
  const avail = available(d), own = ownSeats(d);
  if (state.step === 0) {
    $("#venue-line").textContent = state.list === "loading" ? "Loading dinner dates…"
      : state.list === "error" ? "Dinner dates couldn’t be loaded."
      : d ? `One shared table at ${d.venue}. Seats are paid in full when you book.` : "Choose an open date to see seats and the price.";
    $("#qty").textContent = state.qty;
    updateDateDetails();
    const short = d && avail && state.qty > maxQty();
    $("#fit").hidden = !short;
    if (short) {
      const n = maxQty();
      $("#fit").innerHTML = `<p><strong>${esc(d.date)} has ${n} ${n === 1 ? "seat" : "seats"} left</strong>${n < avail ? " for one booking" : ""}, fewer than the ${state.qty} you asked for.</p>
        <button type="button" class="btn btn-ghost" data-fit>Book ${n} ${n === 1 ? "seat" : "seats"} instead</button>
        <span class="fine">or choose another date above.</span>`;
    }
    $("#seat-deadline").hidden = !d && state.list !== "loading";
    if (d) $("#seat-deadline").textContent = deadlineText(d.startsAt);
    // While a hold request is pending, the date and seat count are frozen so what's shown can't drift from what
    // the server is holding.
    document.querySelectorAll("#dates input").forEach((i) => (i.disabled = state.busy || i.closest(".date").classList.contains("sold")));
    $("#minus").disabled = state.busy || !d || state.qty <= 1;
    $("#plus").disabled = state.busy || !d || state.qty >= maxQty();
    $("#qty-note").textContent = !d
      ? "Choose a date first."
      : !avail
      ? "This dinner is sold out."
      : own
        ? `You hold ${own} here · ${d.seatsLeft} more left`
        : state.qty >= maxQty()
          ? maxQty() < S.seatCap ? `${maxQty()} left on this date` : `Up to ${S.seatCap} per booking`
          : `${d.seatsLeft} left · up to ${S.seatCap} per booking`;
  }
  $("#qty-box").hidden = state.step !== 0;
  // While any request is pending: Guests is read-only and no step link works, so nothing can change under it.
  document.querySelectorAll('[data-panel="1"] input, [data-panel="1"] select, [data-go]').forEach((el) => (el.disabled = state.busy));
  renderDinner(d, seats);
  $("#sum-line").textContent = d ? `${seats} × ${aed(price)}` : "Choose a date";
  $("#sum-total").textContent = d ? aed(total) : "";
  $("#next").textContent = state.expired
    ? "Hold seats again"
    : ["Continue", "Review and pay", `Pay ${aed(total)}`][state.step];
  $("#next").disabled = state.busy
    || (state.step === 0 && !state.expired && (state.list !== "ready" || !avail || !fits())); // a bookable date that fits the party
  tick();
}

function go(step) {
  if (state.step === 1) saveGuests();
  state.step = step;
  if (!state.expired) notice(null);
  // Build guest blocks / review only when a step opens. render() runs on every busy/timer/state change and
  // must never rebuild the guest form, or it would wipe what the buyer has typed but not yet saved.
  if (step === 1) renderGuests();
  if (step === 2) renderReview();
  render();
  scrollTo({ top: 0, behavior: "instant" });
  // Move focus to the new step's heading so keyboard and screen reader users land at the top of the step.
  $(`[data-panel="${step}"] h1`).focus({ preventScroll: true });
}
document.querySelectorAll("[data-go]").forEach((b) => (b.onclick = () => {
  if (state.busy) return;
  const step = +b.dataset.go;
  if (step !== 0) return go(step);
  // Back to Seats: show current availability (others may have booked since), counting this buyer's own hold.
  // The held dinner stays selected if it is still listed; if it has gone, the guest chooses again.
  busy(async () => { await refreshDinners(); go(0); });
}));

// The hold is over. The guest may have paid in time (Back from Ziina, a second tab), so ask before saying it's gone.
async function expire() {
  if (state.step === 1) saveGuests();
  state.expired = true;
  state.busy = true;
  render();
  const hold = state.hold;
  const r = hold && await api(`/api/holds/${hold.id}/payment`).catch(() => null);
  if (state.hold !== hold) return; // a new hold arrived meanwhile
  if (r?.status === 200 && ["confirmed", "pending", "unconfirmed", "cancelled"].includes(r.body.outcome)) return toPayment();
  state.busy = false;
  render();
  notice(EXPIRED_MSG);
}

async function busy(fn) {
  state.busy = true; render();
  try { await fn(); } catch (e) { console.error(e); notice("We couldn’t reach A’abali. Check your connection and try again. What you’ve typed is still here."); }
  finally { state.busy = false; render(); }
}

const heldDinner = (id, d) => ({ id, date: dubai.dateYear(d.startsAt), time: dubai.time(d.startsAt), venue: d.venue, startsAt: d.startsAt });
const MOVED_MSG = (d) => `The host has just changed this dinner. It’s now on ${d.date} at ${d.time}${d.venue ? `, ${d.venue}` : ""}. Your seats are held.`;
// Continue on Seats: hold the seats on the server (reusing a live hold for the same dinner and seat count).
async function holdSeats() {
  if (holdLive() && state.hold.dinnerId === state.dinner.id && state.hold.seats === state.qty) return go(1);
  const asked = state.dinner; // the dinner the guest chose; its date/time/venue are what the hold is for
  const token = newToken(), replaces = tokens;
  keepTokens([...tokens, token]); // before asking: the answer may never arrive
  const { status, body } = await api("/api/holds", { method: "POST", body: { dinnerId: asked.id, seats: state.qty, token, replaces } });
  if (status === 201) {
    keepTokens([body.token]);
    // The hold response is the source of truth for seats, price, date and place. No availability refresh here, so a later
    // list can't change what Guests and Review show.
    state.hold = { id: body.id, token: body.token, dinnerId: body.dinnerId, seats: body.seats, unitPriceFils: body.unitPriceFils,
      endsAt: Date.now() + body.secondsLeft * 1000, // server-relative, so a wrong device clock can't stretch the hold
      dinner: heldDinner(body.dinnerId, body) };
    store.set("aabali.hold", { id: body.id, token: body.token });
    state.expired = false;
    state.qty = body.seats;
    go(1);
    if (body.startsAt !== asked.startsAt || body.venue !== asked.venue) notice(MOVED_MSG(state.hold.dinner)); // moved since the list loaded
    return;
  }
  if (status < 500) keepTokens(replaces);
  // Refused: any previous hold is untouched on the server (it is released only when a new hold succeeds).
  const loaded = await refreshDinners();
  render();
  if (loaded && !state.dinner) {
    // The chosen dinner is no longer bookable: nothing is selected and the guest must pick another open date.
    return notice(`${asked.date} is no longer available${body.error ? ` (${body.error.replace(/\.$/, "").toLowerCase()})` : ""}. Choose another open date to continue.`);
  }
  const message = body.error ?? "Those seats couldn’t be held. Please try again.";
  if (holdLive()) {
    const n = state.hold.seats, held = dinners.find((d) => d.id === state.hold.dinnerId);
    const what = `${n} ${n === 1 ? "seat" : "seats"}${held ? ` on ${held.date}` : ""}`;
    return notice(`${message} Your ${what} ${n === 1 ? "is" : "are"} still held for you.`, {
      label: `Continue with your ${n} held ${n === 1 ? "seat" : "seats"}`,
      onClick: resumeHold,
    });
  }
  notice(message);
}

// Go back to the buyer's retained hold (its dinner and seat count), keeping any guest details already typed.
function resumeHold() {
  if (!holdLive()) return expire();
  state.dinner = dinners.find((d) => d.id === state.hold.dinnerId) ?? state.hold.dinner;
  state.qty = state.hold.seats;
  renderDates();
  go(1);
}

// Review and pay on Guests: save the booker and one block per seat against the live hold.
// The payload is captured by the caller before the form is locked (disabled fields drop out of FormData).
async function saveDetails(details) {
  const { status, body } = await api(`/api/holds/${state.hold.id}/details`, { method: "PUT", body: details });
  if (status === 200) {
    state.saved = { booker: body.booker, guests: body.guests };
    go(2);
    return keepDraft(true);
  }
  if (status === 410 || status === 404) return expire();
  notice(body.error ?? "Those details couldn’t be saved. Please check them and try again.");
}

$("#co").addEventListener("submit", (e) => {
  e.preventDefault();
  if (state.busy) return;
  if (state.expired) {
    // Hold the same seats again if they're still free; otherwise Seats shows what is. Everything typed stays.
    return busy(async () => {
      await refreshDinners();
      state.expired = false;
      state.hold = null;
      go(0);
      if (state.list === "ready" && fits()) await holdSeats();
    });
  }
  if (state.step === 0) return busy(holdSeats);
  if (state.step === 1) {
    notice(null);
    checkFields();
    if (!$("#co").reportValidity()) return;
    if (!holdLive()) return expire();
    saveGuests();
    const f = new FormData($("#co"));
    const details = {
      booker: { name: f.get("bookerName"), email: f.get("bookerEmail"), phone: f.get("bookerPhone") },
      guests: state.guests.slice(0, state.qty).map((g) => ({ ...g, allergies: [...g.allergies] })),
    };
    return busy(() => saveDetails(details));
  }
  if (!holdLive()) return expire();
  return busy(pay);
});

// Pay: the server prices the booking from
// what it stored and creates the Ziina payment; we only follow the link.
async function pay() {
  // A lost connection leaves the payment unstarted or reused: the server shares one payment per hold, so trying again
  // is safe and never charges twice.
  const { startsAt, venue } = state.hold.dinner; // what this page shows: the server refuses if the dinner has moved
  const res = await api(`/api/holds/${state.hold.id}/pay`, { method: "POST", body: { startsAt, venue } }).catch(() => null);
  if (!res) return notice("We couldn’t reach A’abali, so the payment didn’t start. Check your connection and press Pay again. Trying again won’t charge you twice.");
  const { status, body } = res;
  if (status === 200 && body.redirectUrl) {
    location.assign(body.redirectUrl);
    return new Promise(() => {}); // stay locked while the browser leaves for Ziina
  }
  if (body.paid) return toPayment(); // already paid, or Ziina is still processing it
  if (status === 410 || status === 404) return expire();
  if (body.dinner) { state.hold.dinner = heldDinner(state.hold.dinnerId, body.dinner); renderReview(); render(); }
  notice(body.error ?? "The payment couldn’t be started. Please try again.");
}

function tick() {
  const el = $("#hold");
  if (!el) return; // checkout was replaced by a message (stop)
  el.hidden = !holdLive();
  if (!state.hold || state.expired) return;
  const s = Math.max(0, Math.round((state.hold.endsAt - Date.now()) / 1000));
  if (s === 0) return expire();
  $("#hold-soon").textContent = s <= 120 ? "Your seats are held for less than two more minutes." : "";
  el.textContent = `Seats held for ${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}
setInterval(tick, 1000);

// Nothing can be booked: a message instead of checkout.
function stop(title, text) {
  $(".steps").hidden = true;
  $("#co").innerHTML = `<div class="co-main"><h1>${title}</h1><p class="lede">${text} <a href="./">Back to the homepage</a></p></div>`;
}
async function init() {
  render(); // Continue stays disabled while the list loads
  const first = loadDinners(); // asked for together with the settings, so the page fills in sooner
  first.catch(() => {});
  const config = await loadConfig();
  if (config.payments === false) return stop("Online booking isn’t open yet.", "Seats can’t be booked here for now. Dates and menus are on the homepage.");
  for (const el of document.querySelectorAll("[data-pay-test]")) el.hidden = config.test !== true;
  try { if (!config.payments) throw new Error("Site settings didn't load"); dinners = await first; state.list = "ready"; if (await restoreHold()) return; } catch (e) {
    console.error(e);
    state.list = "error";
    renderDates();
    render();
    $("#retry-dates").onclick = () => busy(init); // retry the whole first load (selection rules included)
    return;
  }
  const open = dinners.find((d) => d.seatsLeft);
  const requested = wanted && dinners.find((d) => d.id === wanted && d.seatsLeft);
  // A requested dinner that can't be booked selects nothing: the guest chooses an open date themselves.
  state.dinner = wanted ? requested ?? null : open ?? null;
  if (!open) {
    return stop(dinners.length ? "Every upcoming dinner is sold out." : "No dinners are open for booking right now.", "New dates are announced on the homepage.");
  }
  renderDates(); // once: re-rendering on every change would destroy the focused radio
  render();
  // The Reserve link named a dinner that can't be booked any more (sold out since, unpublished or past):
  // say so, and leave the guest on Seats with the next open date selected so they can pick another.
  if (wanted && !state.dinner) {
    const gone = dinners.find((d) => d.id === wanted);
    notice(gone
      ? `${gone.date} has just sold out. Choose another open date below to continue.`
      : "The dinner you chose is no longer open for booking. Choose an open date below to continue.");
  }
}
// Back from Ziina, or a reload: carry on with the hold this tab started (kept in sessionStorage) rather than holding
// the seats a second time. The server's copy of the hold is the source of truth for seats, price and details.
async function restoreHold() {
  const saved = store.get("aabali.hold"), draft = store.get("aabali.draft");
  if (draft) { state.guests = draft.guests ?? []; fillBooker(draft.booker); }
  if (!saved?.id || !saved.token) return false;
  if (!tokens.includes(saved.token)) keepTokens([...tokens, saved.token]);
  const r = await fetch(`/api/holds/${saved.id}`, { headers: { "x-hold-token": saved.token }, signal: AbortSignal.timeout(15000) });
  if (r.status === 404) return false;
  if (!r.ok) throw new Error(`Hold request failed (${r.status})`); // not "no hold": init offers Try again
  const h = await r.json();
  // Paid, or a payment on its way: show its page, never a second checkout. Once that page has shown a settled booking it
  // clears aabali.hold (payment.js), so the next Reserve in this tab starts a new booking.
  if (h.status === "confirmed" || h.paying) { location.replace(`payment.html?booking=${h.id}`); return true; }
  const listed = dinners.find((d) => d.id === h.dinnerId);
  // Another date chosen: the old hold's token stays in `tokens`, so holding the new date releases it.
  if (!listed || h.status !== "held" || !h.secondsLeft || (wanted && wanted !== h.dinnerId)) return false;
  state.hold = { id: h.id, token: saved.token, dinnerId: h.dinnerId, seats: h.seats, unitPriceFils: h.unitPriceFils,
    endsAt: Date.now() + h.secondsLeft * 1000, dinner: heldDinner(h.dinnerId, h) };
  state.dinner = listed;
  state.qty = h.seats;
  const ready = h.booker.name && h.guests.length === h.seats && draft?.saved !== false; // false: typed changes not saved yet
  if (ready) {
    state.guests = h.guests.map((g, i) => ({ name: g.name, allergies: g.allergies ?? [], diet: g.diet, notes: g.notes ?? "",
      me: i === 0 && !!g.name && g.name === h.booker.name }));
    fillBooker(h.booker);
    state.saved = { booker: h.booker, guests: state.guests };
  }
  renderDates();
  go(ready ? 2 : 1);
  notice(`Your ${h.seats} ${h.seats === 1 ? "seat is" : "seats are"} still held. ${ready ? "Check the details and pay when you’re ready." : "Finish the guest details to continue."}`);
  return true;
}
// Back from Ziina can bring this page back from the browser's cache still locked on Pay; reload it so restoreHold()
// picks the hold up from the server.
addEventListener("pageshow", (e) => { if (e.persisted) location.reload(); });

init();
