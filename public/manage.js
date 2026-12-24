// Manage Booking (Ticket 07). Opens only from the private link in the confirmation email: /manage#<token>. The token
// stays in the fragment (never sent to the server as part of the URL) and goes to the API in a header.
// Ticket 08: the buyer can cancel the whole booking under the test policy. Opening the page or the cancellation
// preview sends nothing that changes the booking; only "Yes, cancel" does, and the server checks the rule again.
const main = document.querySelector("#booking");
let loadSequence = 0;
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const show = (title, html, eyebrow = "Manage booking") => {
  main.innerHTML = `<p class="eyebrow">${eyebrow}</p><h1 tabindex="-1">${title}</h1>${html}`;
  main.querySelector("h1").focus({ preventScroll: true });
};
const invalid = () => show("This booking link isn’t valid",
  `<p class="lede">Open the <strong>Manage your booking</strong> button in your confirmation email. If it still doesn’t work, contact A’abali and quote the booking reference from that email.</p>
  <div class="pb-actions"><a class="btn btn-ghost btn-block" href="./">Back to the homepage</a></div>`);

async function load() {
  const sequence = ++loadSequence;
  const token = location.hash.slice(1); // the token uses URL-safe characters only
  if (!token) return invalid();
  main.innerHTML = '<p class="eyebrow">Manage booking</p><h1 tabindex="-1">Opening your booking…</h1>';
  // A server that never answers would otherwise leave "Opening your booking…" up forever.
  const r = await fetch("/api/manage", { headers: { "x-manage-token": token }, signal: AbortSignal.timeout(15000) }).catch(() => null);
  if (sequence !== loadSequence) return;
  if (r?.status === 404) return invalid();
  const b = r?.ok ? await r.json().catch(() => null) : null;
  if (sequence !== loadSequence) return;
  if (!b) return show("We couldn’t open your booking", `<p class="lede">It didn’t load this time. Please check your connection and try again.</p>
    <div class="pb-actions"><button type="button" class="btn btn-accent btn-block" onclick="load()">Try again</button></div>`);

  render(b, token);
}

const seatText = (n) => `${n} ${n === 1 ? "seat" : "seats"}`;
const when = (iso) => `${dubai.date(iso)} at ${dubai.time(iso)}`;
// The host sends refunds herself, then marks them.
const REFUND = { due: () => "A’abali will send your refund and email you when it’s done.",
  completed: (a) => `Your refund of ${a} has been sent. Your bank may take 5–7 business days to show it.` };

function cancelHtml(b, notice) {
  const c = b.cancellation;
  if (b.status === "cancelled") return `<div class="notice" role="status" tabindex="-1" id="cancel-result">Your booking is cancelled.
      ${c.refund?.status ? `${REFUND[c.refund.status](aed(c.refund.amountFils))}<br><small>Refund ${aed(c.refund.amountFils)} · ${seatText(c.seatsReleased ?? b.seats)} released · cancelled on ${when(c.cancelledAt)}.${c.refund.test ? " This is a test booking, so no money moves." : ""}</small>`
        : `We have no refund record for this cancellation yet. Quote ${esc(b.reference)} if you contact A’abali.`}</div>`;
  const policy = c.testPolicy ? `<p class="fine"><strong>Test policy, not final:</strong> 7 days before dinner. Refunds in this test move no money.</p>` : "";
  if (!c.eligible) return `<section class="pb-card"><h2>Cancel booking</h2>
      ${notice ? `<p class="form-error" role="alert">${esc(notice)}</p>` : ""}
      <p>Cancellation closed on ${when(c.cancelBy)}. To ask about your booking, contact A’abali and quote ${esc(b.reference)}.</p>${policy}</section>`;
  return `<section class="pb-card" id="cancel"><h2>Cancel booking</h2>
      <p>You can cancel the whole booking until <strong>${when(c.cancelBy)}</strong> for a refund of the original charge.</p>${policy}
      <button type="button" class="btn btn-ghost btn-block" id="cancel-start">Cancel this booking…</button>
      <div id="cancel-confirm" hidden>
        <p class="notice">You’re cancelling the whole booking: <strong>${seatText(c.seats)}</strong> will be released for others to book.
          A’abali will send your refund of <strong>${aed(c.refundFils)}</strong> and email you when it’s done. It isn’t instant.</p>
        <p class="form-error" role="alert" id="cancel-error"></p>
        <button type="button" class="btn btn-accent btn-block" id="cancel-yes">Yes, cancel my booking</button>
        <button type="button" class="btn btn-ghost btn-block" id="cancel-no" style="margin-top:10px">Keep my booking</button>
      </div></section>`;
}

// Outcome first (status line), then the dinner ticket with how to get there, then guests, then cancelling.
function render(b, token, notice) {
  const seats = seatText(b.seats);
  const cancelled = b.status === "cancelled";
  const rows = [["Reference", esc(b.reference)]];
  if (!cancelled && !b.closed) rows.push(["Address", b.address ? esc(b.address) : "We’ll email the exact address before dinner."]);
  if (b.arrivalDetails) rows.push(["Arrival", esc(b.arrivalDetails)]);
  show(cancelled ? "Booking cancelled" : "Your booking", `<p class="pb-status ${cancelled ? "is-off" : "is-ok"}">${cancelled ? "Cancelled" : "Confirmed"} · ${seats} · paid ${aed(b.totalFils)}</p>
    ${cancelled ? cancelHtml(b) : ""}
    ${ticket(b.startsAt, esc(b.venue), rows, { past: cancelled, note: cancelled || b.closed ? "" : "These details are private to your booking." + (new Date(b.startsAt) - Date.now() > 864e5 ? " Your reminder email the day before dinner repeats them." : "") })}
    ${b.closed ? `<section class="pb-card pb-card-quiet"><p>This dinner was some time ago, so this link no longer shows the address or guest details.</p></section>` : `<section class="pb-card"><h2>Guests</h2>
      <p class="fine">Booked by ${[b.booker.name, b.booker.email, b.booker.phone].filter(Boolean).map(esc).join(" · ")}</p>
      <ul class="rv-guests">${b.guests.map((g) => `<li>
        <strong>Seat ${g.seat} · ${esc(g.name)}</strong>
        ${g.allergies.length ? `<span class="allergy">Allergies: ${g.allergies.map(esc).join(", ")}</span>` : `<small>No allergies declared</small>`}
        ${g.diet !== "No restriction" ? `<small>${esc(g.diet)}</small>` : ""}${g.notes ? `<small>${esc(g.notes)}</small>` : ""}
      </li>`).join("")}</ul></section>`}
    ${cancelled || b.closed ? "" : `${cancelHtml(b, notice)}<section class="pb-card pb-card-quiet"><h2>Need to change something?</h2>
      <p>To change guest details, contact A’abali and quote ${esc(b.reference)}.</p></section>`}`, cancelled ? "Cancelled" : "Manage booking");
  if (cancelled || b.closed || !b.cancellation.eligible) return;
  const confirm = $("#cancel-confirm"), start = $("#cancel-start");
  start.onclick = () => { confirm.hidden = false; start.hidden = true; $("#cancel-yes").focus(); };
  $("#cancel-no").onclick = () => { confirm.hidden = true; start.hidden = false; start.focus(); };
  $("#cancel-yes").onclick = async (e) => {
    const yes = e.currentTarget;
    const sequence = loadSequence;
    yes.disabled = $("#cancel-no").disabled = true;
    yes.textContent = "Cancelling…";
    const r = await fetch("/api/manage/cancel", { method: "POST", headers: { "x-manage-token": token }, signal: AbortSignal.timeout(20000) }).catch(() => null);
    const out = r ? await r.json().catch(() => null) : null;
    if (sequence !== loadSequence || token !== location.hash.slice(1)) return; // the link changed meanwhile
    if (r?.status === 404) return invalid();
    if (out?.reference) {
      render(out, token, out.error); // cancelled (new or earlier), or closed meanwhile (409)
      // On a phone the button sits far down the page: bring the result to the top of the screen and focus it.
      scrollTo({ top: 0, behavior: "instant" });
      (main.querySelector("#cancel-result") ?? main.querySelector("[role=alert]:not(:empty)") ?? main.querySelector("h1")).focus({ preventScroll: true });
      return;
    }
    $("#cancel-error").textContent = "We couldn’t confirm whether your booking was cancelled. Try again to check its status.";
    yes.disabled = $("#cancel-no").disabled = false;
    yes.textContent = "Yes, cancel my booking";
  };
}
const $ = (q) => main.querySelector(q);
addEventListener("hashchange", load);
load();
