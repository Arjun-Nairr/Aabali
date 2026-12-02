// Post-dinner survey (Ticket 10). Opens only from the private link in the feedback email: /feedback#<token>. The token
// stays in the fragment and goes to the API in a header. One response per booking: once sent, the page shows it.
const main = document.querySelector("#feedback");
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const token = location.hash.slice(1);
const show = (title, html, eyebrow = "After your dinner") => {
  main.innerHTML = `<p class="eyebrow">${eyebrow}</p><h1 tabindex="-1">${title}</h1>${html}`;
  main.querySelector("h1").focus({ preventScroll: true });
};
const invalid = () => show("This feedback link isn’t valid",
  `<p class="lede">Open the <strong>Share your feedback</strong> button in the email from A’abali. If it still doesn’t work, contact us and quote the booking reference from that email.</p>
  <div class="pb-actions"><a class="btn btn-ghost btn-block" href="./">Back to the homepage</a></div>`);
const RATINGS = ["", "Poor", "Fair", "Good", "Very good", "Excellent"];

async function load() {
  if (!token) return invalid();
  const r = await fetch("/api/feedback", { headers: { "x-feedback-token": token }, signal: AbortSignal.timeout(15000) }).catch(() => null);
  if (r?.status === 404) return invalid();
  const v = r?.ok ? await r.json().catch(() => null) : null;
  if (!v) return show("We couldn’t open your survey", `<p class="lede">It didn’t load this time. Please check your connection and try again.</p>
    <div class="pb-actions"><button type="button" class="btn btn-accent btn-block" onclick="load()">Try again</button></div>`);
  v.response ? thanks(v, false) : form(v);
}

function thanks(v, fresh) {
  const r = v.response;
  show(fresh ? "Thank you" : "We have your feedback", `<p class="pb-status is-ok">${fresh ? "Sent to the A’abali team" : "Already sent"}</p>
    <p class="lede">${fresh ? "Your feedback is with the A’abali team." : "This booking’s feedback was already sent, so there’s nothing more to do."}</p>
    <section class="pb-card"><h2>Your rating</h2><p class="pb-score"><strong>${r.rating}</strong><span>of 5 · ${RATINGS[r.rating]}</span></p>
      ${r.stoodOut ? `<h3 class="label" style="margin-top:20px">What stood out</h3><p class="pb-quote">${esc(r.stoodOut)}</p>` : ""}
      ${r.improve ? `<h3 class="label" style="margin-top:20px">What we could improve</h3><p class="pb-quote">${esc(r.improve)}</p>` : ""}</section>
    <p class="fine">${r.quoteOk ? "You allowed A’abali to quote this feedback." : "A’abali won’t quote this feedback."} Booking ${esc(v.reference)}.</p>
    <div class="pb-actions"><a class="btn btn-ghost btn-block" href="./">Back to the homepage</a></div>`);
}

// The rating: five numerals; what each means shows at the ends of the scale and, once chosen, under it, so no label
// has to fit inside a button. Each option's accessible name carries its meaning ("4, Very good").
function form(v, typed = {}, error = "") {
  const when = `${dubai.date(v.startsAt)}`;
  show(`How was your evening${v.firstName ? `, ${esc(v.firstName)}` : ""}?`, `
    <p class="lede">Your A’abali dinner on ${when}. It takes a minute; only the rating is needed.</p>
    <form id="fb" novalidate>
      ${error ? `<p class="form-error" role="alert">${esc(error)}</p>` : ""}
      <section class="pb-card">
      <fieldset class="pb-rating">
        <legend>Overall, how was it?</legend>
        <div class="pb-scale">${[1, 2, 3, 4, 5].map((n) => `<label><input type="radio" name="rating" value="${n}" aria-label="${n}, ${RATINGS[n]}" ${typed.rating === n ? "checked" : ""} required><span aria-hidden="true">${n}</span></label>`).join("")}</div>
        <p class="pb-ends" aria-hidden="true"><span>1 · Poor</span><span>Excellent · 5</span></p>
        <p class="pb-chosen" aria-hidden="true">${typed.rating ? RATINGS[typed.rating] : ""}</p>
      </fieldset>
      <label class="field">What stood out? <span class="opt">optional</span><textarea name="stoodOut" rows="3" maxlength="${v.maxLength}">${esc(typed.stoodOut ?? "")}</textarea></label>
      <label class="field">What could we improve? <span class="opt">optional</span><textarea name="improve" rows="3" maxlength="${v.maxLength}">${esc(typed.improve ?? "")}</textarea></label>
      <label class="check quote"><input type="checkbox" name="quoteOk" ${typed.quoteOk ? "checked" : ""}>A’abali may quote this feedback, for example on the website</label>
      </section>
      <div class="pb-actions"><button class="btn btn-accent btn-block">Send feedback</button></div>
      <p class="fine">Private to your booking (${esc(v.reference)}). One response per booking.</p>
    </form>`);
  main.querySelector(".pb-scale").onchange = (e) => { main.querySelector(".pb-chosen").textContent = RATINGS[e.target.value]; };
  main.querySelector("#fb").onsubmit = async (e) => {
    e.preventDefault();
    const f = e.target, rating = Number(f.rating.value);
    const body = { rating, stoodOut: f.stoodOut.value, improve: f.improve.value, quoteOk: f.quoteOk.checked };
    if (!rating) return form(v, body, "Choose a rating from 1 to 5.");
    f.querySelector("button").disabled = true;
    const r = await fetch("/api/feedback", { method: "POST", headers: { "content-type": "application/json", "x-feedback-token": token },
      body: JSON.stringify(body), signal: AbortSignal.timeout(15000) }).catch(() => null);
    const out = r ? await r.json().catch(() => null) : null;
    if (r?.ok && out?.response) return thanks(out, out.justSent);
    if (r?.status === 404) return invalid();
    // No answer, or refused: keep what was typed. Sending again is safe; only one response is ever kept.
    form(v, body, out?.error ?? "Your feedback didn’t send this time. Please try again.");
  };
}

load();
