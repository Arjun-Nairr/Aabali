// Return page after Ziina. It shows only what the server reports for the booking (the server reads the payment
// back from Ziina); the ?result= Ziina sends the buyer back with never marks anything paid.
const params = new URLSearchParams(location.search);
const bookingId = params.get("booking");
const result = params.get("result");
// The tab's active hold (aabali.hold) or, once the booking is settled, its receipt token (aabali.receipts), so this
// receipt still opens after the same tab starts another booking.
const readJSON = (k) => { try { return JSON.parse(sessionStorage.getItem(k) || "null"); } catch { return null; } };
const saved = readJSON("aabali.hold");
const receipts = readJSON("aabali.receipts") ?? {};
const token = saved?.id === bookingId ? saved.token : receipts[bookingId] ?? null;
// A settled booking is finished in checkout: keep its receipt, and let the next Reserve start a new booking.
function settled(ended) {
  receipts[bookingId] = token;
  sessionStorage.setItem("aabali.receipts", JSON.stringify(receipts));
  // The details typed for it aren't needed any more. (After an ended hold they are: the guest may start again.)
  if (readJSON("aabali.hold")?.id === bookingId) for (const k of ["aabali.hold", "aabali.holds", ...(ended ? [] : ["aabali.draft"])]) sessionStorage.removeItem(k);
}
const main = document.querySelector("#result");
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
let polls = 0, showing = "", endsAt = 0, timer = 0;

// Every state leads with its outcome: an eyebrow, the heading and a status line; then the one next action.
function show(title, html, focus = true, eyebrow = "Your booking") {
  main.innerHTML = `<p class="eyebrow">${eyebrow}</p><h1 tabindex="-1">${title}</h1>${html}`;
  if (focus) main.querySelector("h1").focus({ preventScroll: true });
}
const seatsText = (n) => `${n} ${n === 1 ? "seat" : "seats"}`;
const left = () => {
  const s = Math.max(0, Math.round((endsAt - Date.now()) / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

async function check() {
  if (!token) {
    return show("We can’t show this booking here",
      `<p class="lede">Open this page in the same browser tab you used to book. If you paid, your booking is still processed, and we email you the result.</p>
      <div class="pb-actions"><a class="btn btn-ghost btn-block" href="./">Back to the homepage</a></div>`);
  }
  const r = await fetch(`/api/holds/${bookingId}/payment`, { headers: { "x-hold-token": token }, signal: AbortSignal.timeout(25000) }).catch(() => null);
  const b = r ? await r.json().catch(() => ({})) : {};
  // No answer (connection lost, server unreachable): the payment's status is unknown, so say only that and offer a
  // fresh check. Nothing here starts a payment.
  if (!r || r.status >= 500) {
    clearInterval(timer);
    show("We couldn’t check your payment", `<p class="pb-status">Status unknown</p>
      <p class="lede">We couldn’t reach A’abali just now, so we can’t tell you whether your payment went through. Nothing has changed with your booking because of this. Check your connection and try again.</p>
      <div class="pb-actions"><button type="button" class="btn btn-accent btn-block" id="again">Check again</button></div>
      <p class="fine">If you paid, you’ll also get a confirmation email once the payment is confirmed.</p>`, true, "Connection lost");
    document.querySelector("#again").onclick = () => { polls = 0; check(); };
    return;
  }
  if (!r.ok) return show("We can’t find this booking", `<p class="lede">${esc(b.error ?? "Please try again.")}</p>
    <div class="pb-actions"><a class="btn btn-ghost btn-block" href="./">Back to the homepage</a></div>`);
  // Sent back by Ziina as paid, but it hasn't told us yet: keep waiting, even once the hold has ended.
  b.waiting = b.outcome === "pending" || (result === "success" && b.paymentOpen && ["unpaid", "expired"].includes(b.outcome));
  if (!b.waiting && ["confirmed", "cancelled", "unconfirmed", "expired"].includes(b.outcome)) settled(b.outcome === "expired");
  render(b);
}
const REFUND_TEXT = {
  completed: (a) => `Your refund of ${a} has been sent. Your bank may take 5–7 business days to show it.`,
  due: (a) => `A’abali will send your refund of ${a} and email you when it’s done.`,
};

function render(b) {
  clearInterval(timer);
  const when = `${dubai.date(b.startsAt)} at ${dubai.time(b.startsAt)}`;
  const what = `${seatsText(b.seats)} at ${esc(b.venue)} on ${when}`;
  const card = (rows, opts) => ticket(b.startsAt, esc(b.venue), [["Seats", seatsText(b.seats)], ...rows], opts);
  const home = `<a class="btn btn-ghost btn-block" href="./">Back to the homepage</a>`;
  const retry = `<button type="button" class="btn btn-accent btn-block" id="retry">Try the payment again</button>`;
  const again = `<a class="btn btn-accent btn-block" href="checkout.html?dinner=${b.dinnerId}">Start a new booking</a>`;
  const waiting = b.waiting;
  if (waiting && polls++ < 30) setTimeout(check, 2000);
  const stopped = waiting && polls > 30; // 30 checks (a minute or two); after that the buyer checks again themselves

  if (waiting && !stopped && showing === "waiting") return; // already on screen: redrawing it every 2 s would flash
  showing = waiting && !stopped ? "waiting" : "";
  if (b.outcome === "confirmed") {
    const later = new Date(b.startsAt) - Date.now() > 864e5; // booked inside 24 hours: the confirmation already has it all
    show("Your booking is confirmed", `<p class="pb-status is-ok">Paid ${aed(b.totalFils)} · ${seatsText(b.seats)}</p>
      ${card([["Reference", esc(b.reference)], ["Paid", aed(b.totalFils)]])}
      <section class="pb-card"><h2>What happens next</h2><ol class="next-steps">
        <li><span>We’re emailing your confirmation now, with a private link to <strong>Manage your booking</strong>.</span></li>
        <li><span>The exact address and parking details are on that page as soon as they’re set.</span></li>
        ${later ? "<li><span>Your reminder the day before dinner repeats them.</span></li>" : ""}</ol>
        <p class="fine">${new Date(b.cancelBy) > Date.now() ? `To cancel for a refund, use that page by ${dubai.date(b.cancelBy)} at ${dubai.time(b.cancelBy)} (Dubai time).`
          : "Cancellation for a refund closes seven days before dinner, so this booking can no longer be cancelled for a refund."}</p></section>
      <div class="pb-actions">${home}</div>`, true, "See you at the table");
  } else if (stopped) {
    show("Your payment is still processing", `<p class="pb-status is-wait">Waiting for Ziina</p>
      <p class="lede">Ziina hasn’t confirmed your payment yet, and this page has stopped checking by itself. Check again in a moment. You can also close it: your booking is confirmed as soon as Ziina confirms the payment, and we email your confirmation.</p>
      <div class="pb-actions"><button type="button" class="btn btn-accent btn-block" id="again">Check again</button></div>${card([])}`, true, "Payment");
    document.querySelector("#again").onclick = () => { polls = 0; check(); };
  } else if (waiting) {
    show("Your payment is processing", `<p class="pb-status is-wait">Checking with Ziina…</p>
      <p class="lede">This page updates by itself. You can also close it: your booking is confirmed as soon as Ziina confirms the payment.</p>${card([])}`, true, "Payment");
  } else if (b.outcome === "unpaid" || b.outcome === "failed") {
    endsAt = Date.now() + b.secondsLeft * 1000;
    show(b.outcome === "failed" ? "Your payment didn’t go through" : "Your payment wasn’t completed",
      `<p class="pb-status is-off">Not booked · not charged</p>
      <p class="lede">No booking was made and you haven’t been charged. Your ${seatsText(b.seats)} on ${when} are still held.</p>
      <p class="hold-left"><strong id="left">${left()}</strong><span>left on your hold</span></p>
      <div class="pb-actions">${retry}</div>${card([])}`, true, "Payment");
    timer = setInterval(() => {
      if (Date.now() >= endsAt) return check();
      document.querySelector("#left").textContent = left();
    }, 1000);
    document.querySelector("#retry").onclick = (e) => pay(e, { startsAt: b.startsAt, venue: b.venue });
  } else if (b.outcome === "cancelled") {
    const refund = b.refund && (b.refund.test ? "This was a practice booking, so no money moves." : REFUND_TEXT[b.refund.status]?.(aed(b.refund.amountFils)));
    show("This booking was cancelled", `<p class="pb-status is-off">Cancelled on ${dubai.date(b.cancelledAt)}</p>
      <p class="lede">Your booking for ${what} was cancelled. The seats went back on sale.${refund ? ` ${refund}` : ""}</p>
      ${card([["Reference", esc(b.reference)]], { past: true })}
      <p class="fine">For the latest refund status, open Manage your booking from your confirmation email.</p>
      <div class="pb-actions">${home}</div>`, true, "Cancelled");
  } else if (b.outcome === "unconfirmed") {
    // The reason and the amount charged aren't known for certain here (a different amount, a released hold, seats gone),
    // so the message stays neutral. The host sees the payment under Needs attention for refund review.
    show("We couldn’t confirm your booking", `<p class="pb-status is-wait">With the host for review</p>
      <p class="lede">Ziina reported a payment, and your booking couldn’t be confirmed. The host will review the payment and follow up about the refund.</p>
      <p class="fine">Your reference is <strong>${esc(b.reference)}</strong>. Please don’t pay again for this booking.</p>
      <div class="pb-actions">${home}</div>`, true, "Payment");
  } else {
    show("Your seat hold has ended", `<p class="pb-status">Not booked · not charged</p>
      <p class="lede">No payment was taken for this hold and the seats went back on sale.</p><div class="pb-actions">${again}</div>`, true, "Hold ended");
  }
}

// Retry. The server reuses a payment already in progress for this hold, so pressing again never starts a second one.
async function pay(e, shown) {
  const btn = e.currentTarget;
  btn.disabled = true;
  const r = await fetch(`/api/holds/${bookingId}/pay`, { method: "POST", headers: { "x-hold-token": token, "content-type": "application/json" }, body: JSON.stringify(shown) }).catch(() => null);
  const b = r ? await r.json().catch(() => ({})) : {};
  if (r?.ok && b.redirectUrl) return location.assign(b.redirectUrl);
  btn.disabled = false;
  if (r?.status === 410 || b.paid) { polls = 0; return check(); }
  if (b.dinner) await check(); // the dinner moved: show its new date and place
  document.querySelector("#pay-error")?.remove();
  document.querySelector("#retry")?.insertAdjacentHTML("beforebegin", `<p class="notice" role="alert" id="pay-error" tabindex="-1">${esc(!r
    ? "We lost the connection before we could check whether the payment started. Check your connection and try again. We’ll check the existing payment before starting another."
    : b.error ?? "The payment couldn’t be started. Please try again.")}</p>`);
  document.querySelector("#pay-error")?.focus();
}

// The test-mode line shows only while payments really run in Ziina test mode (as in checkout).
loadConfig().then((c) => { for (const el of document.querySelectorAll("[data-pay-test]")) el.hidden = c.test !== true; });
check();
