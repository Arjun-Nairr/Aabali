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
function settled() {
  receipts[bookingId] = token;
  sessionStorage.setItem("aabali.receipts", JSON.stringify(receipts));
  if (readJSON("aabali.hold")?.id === bookingId) sessionStorage.removeItem("aabali.hold");
}
const main = document.querySelector("#result");
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
let polls = 0, endsAt = 0, timer = 0;

function show(title, html, focus = true) {
  main.innerHTML = `<h1 tabindex="-1">${title}</h1>${html}`;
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
      `<p class="lede">Open this page in the same browser tab you used to book. If you paid, your booking is still processed.</p>`);
  }
  const r = await fetch(`/api/holds/${bookingId}/payment`, { headers: { "x-hold-token": token } }).catch(() => null);
  const b = r ? await r.json().catch(() => ({})) : {};
  // No answer (connection lost, server unreachable): the payment's status is unknown, so say only that and offer a
  // fresh check. Nothing here starts a payment.
  if (!r || r.status >= 500) {
    clearInterval(timer);
    show("We couldn’t check your payment", `<p class="lede">We couldn’t reach A’abali just now, so we can’t tell you whether your payment went through. Nothing has changed with your booking because of this. Check your connection and try again.</p>
      <button type="button" class="btn btn-accent btn-block" id="again" style="margin-top:24px">Check again</button>
      <p class="fine">If you paid, you’ll also get a confirmation email once the payment is confirmed.</p>`);
    document.querySelector("#again").onclick = () => { polls = 0; check(); };
    return;
  }
  if (!r.ok) return show("We can’t find this booking", `<p class="lede">${esc(b.error ?? "Please try again.")}</p>`);
  if (["confirmed", "cancelled", "unconfirmed", "expired"].includes(b.outcome)) settled();
  render(b);
}
const REFUND_TEXT = {
  completed: (a) => `Your refund of ${a} is complete.`,
  pending: (a) => `Your refund of ${a} is being processed.`,
  failed: (a) => `Your refund of ${a} hasn’t gone through yet. The host has been told and will follow up.`,
};

function render(b) {
  clearInterval(timer);
  const when = `${dubai.date(b.startsAt)} at ${dubai.time(b.startsAt)}`;
  const what = `${seatsText(b.seats)} at ${esc(b.venue)} on ${when}`;
  const retry = `<button type="button" class="btn btn-accent btn-block" id="retry" style="margin-top:24px">Try the payment again</button>`;
  const again = `<a class="btn btn-accent btn-block" style="margin-top:24px" href="checkout.html?dinner=${b.dinnerId}">Start a new booking</a>`;
  const first = polls === 0;
  // Ziina can send the buyer back a moment before it reports the payment, so keep checking briefly after "success".
  const waiting = b.outcome === "pending" || (b.outcome === "unpaid" && result === "success");
  if (waiting && polls++ < 30) setTimeout(check, 2000);
  const stopped = waiting && polls > 30; // 30 checks (a minute or two); after that the buyer checks again themselves

  if (b.outcome === "confirmed") {
    show("Your booking is confirmed", `<p class="lede">${what}. Paid ${aed(b.totalFils)}.</p>
      <dl class="facts"><div><dt>Reference</dt><dd>${esc(b.reference)}</dd></div></dl>
      <div class="rv"><h2>What happens next</h2>
        <p>We’re emailing your confirmation now, with a private link to <strong>Manage your booking</strong>. The exact address and parking details are on that page; your reminder the day before dinner repeats them.</p>
        <p>${new Date(b.cancelBy) > Date.now() ? `To cancel for a refund, use that page by ${dubai.date(b.cancelBy)} at ${dubai.time(b.cancelBy)} (Dubai time).`
          : "Cancellation for a refund closes seven days before dinner, so this booking can no longer be cancelled for a refund."}</p></div>
      <a class="btn btn-ghost btn-block" style="margin-top:24px" href="./">Back to the homepage</a>`);
  } else if (stopped) {
    show("Your payment is still processing", `<p class="lede">Ziina hasn’t confirmed your payment yet, and this page has stopped checking by itself. Check again in a moment. You can also close it: your booking is confirmed as soon as Ziina confirms the payment, and we email your confirmation.</p>
      <button type="button" class="btn btn-accent btn-block" id="again" style="margin-top:24px">Check again</button>`);
    document.querySelector("#again").onclick = () => { polls = 0; check(); };
  } else if (waiting) {
    show("Your payment is processing", `<p class="lede">This page updates by itself. You can also close it: your booking is confirmed as soon as Ziina confirms the payment.</p>`, first);
  } else if (b.outcome === "unpaid" || b.outcome === "failed") {
    endsAt = Date.now() + b.secondsLeft * 1000;
    show(b.outcome === "failed" ? "Your payment didn’t go through" : "Your payment wasn’t completed",
      `<p class="lede">No booking was made and you haven’t been charged. Your ${seatsText(b.seats)} on ${when} are still held for <strong id="left">${left()}</strong>.</p>${retry}`);
    timer = setInterval(() => {
      if (Date.now() >= endsAt) return check();
      document.querySelector("#left").textContent = left();
    }, 1000);
    document.querySelector("#retry").onclick = pay;
  } else if (b.outcome === "cancelled") {
    const refund = b.refund && REFUND_TEXT[b.refund.status]?.(aed(b.refund.amountFils));
    show("This booking was cancelled", `<p class="lede">Your booking for ${what} was cancelled on ${dubai.date(b.cancelledAt)}. The seats went back on sale.${refund ? ` ${refund}` : ""}</p>
      <dl class="facts"><div><dt>Reference</dt><dd>${esc(b.reference)}</dd></div></dl>
      <p class="fine">For the latest refund status, open Manage your booking from your confirmation email.</p>
      <a class="btn btn-ghost btn-block" style="margin-top:24px" href="./">Back to the homepage</a>`);
  } else if (b.outcome === "unconfirmed") {
    // The reason and the amount charged aren't known for certain here (a different amount, a released hold, seats gone),
    // so the message stays neutral. The host sees the payment under Needs attention for refund review.
    show("We couldn’t confirm your booking", `<p class="lede">Ziina reported a payment, and your booking couldn’t be confirmed. The host will review the payment and follow up about the refund.</p>
      <a class="btn btn-ghost btn-block" style="margin-top:24px" href="./">Back to the homepage</a>`);
  } else {
    show("Your seat hold has ended", `<p class="lede">No payment was taken for this hold and the seats went back on sale.</p>${again}`);
  }
}

// Retry. The server reuses a payment already in progress for this hold, so pressing again never starts a second one.
async function pay(e) {
  const btn = e.currentTarget;
  btn.disabled = true;
  const r = await fetch(`/api/holds/${bookingId}/pay`, { method: "POST", headers: { "x-hold-token": token } }).catch(() => null);
  const b = r ? await r.json().catch(() => ({})) : {};
  if (r?.ok && b.redirectUrl) return location.assign(b.redirectUrl);
  btn.disabled = false;
  if (r?.status === 410) return check();
  document.querySelector("#pay-error")?.remove();
  btn.insertAdjacentHTML("beforebegin", `<p class="notice" role="alert" id="pay-error" tabindex="-1">${esc(!r
    ? "We lost the connection before we could check whether the payment started. Check your connection and try again. We’ll check the existing payment before starting another."
    : b.error ?? "The payment couldn’t be started. Please try again.")}</p>`);
  document.querySelector("#pay-error").focus();
}

check();
