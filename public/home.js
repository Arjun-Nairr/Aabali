// Homepage: The Next Table, the setting's venue, the menu and the upcoming list all come from /api/dinners (Neon).
// The Next Table leads with the next dinner that still has seats.
const f = (k) => document.querySelector(`[data-f="${k}"]`);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const reserveUrl = (d) => `checkout.html?dinner=${d.id}`;
const seatsText = (n) => `${n} ${n === 1 ? "seat" : "seats"}`;
let previewCheckout = false; // payments off: actions that open checkout say "Preview checkout"
const reserveLabel = () => (previewCheckout ? "Preview checkout" : "Reserve seats");

f("policy").textContent = SITE.cancellationPolicy;
f("seat-cap").textContent = `Up to ${SITE.seatCap} seats in one booking, with a name and dietary details for each guest. You don’t have to attend to book for others.`;

// The date with its year, Dubai time, the public venue, price and availability, grouped beside the booking action.
function nextTable(d) {
  f("date").textContent = d.date;
  f("meta").textContent = `${d.time} Dubai time · one sitting · ${d.venue}`;
  f("meta").hidden = false;
  f("left").textContent = `${d.seatsLeft} of ${d.capacity} seats left`;
  f("meter").style.width = `${Math.round((1 - d.seatsLeft / d.capacity) * 100)}%`;
  f("price").textContent = aed(d.priceFils);
  f("reserve").href = reserveUrl(d);
  document.querySelector(".nt-book").hidden = false;
}

// Nothing bookable: say why in The Next Table, without a reserve button.
function noTable(message, detail) {
  f("date").textContent = message;
  f("status").textContent = detail;
  f("status").hidden = !detail;
}

// A confirmed menu is headed by its dinner's date. Unconfirmed dishes (whatever their source) are a sample. No dishes
// yet: say when the menu comes.
function menu(d) {
  const has = d.menu.length > 0, confirmed = d.menuConfirmed && has;
  f("menu-label").textContent = "The menu";
  f("menu-heading").textContent = confirmed ? d.date : has ? "Sample menu" : "Coming soon";
  f("menu-for").textContent = confirmed ? `${d.time} Dubai time · ${d.venue}`
    : `A sample of the dishes. The menu for ${d.date} is confirmed closer to the dinner.`;
  f("menu-for").hidden = !has;
  f("menu-empty").textContent = `The menu for ${d.date} hasn’t been shared yet. It appears here once it’s ready.`;
  f("menu").innerHTML = d.menu.map((m, i) => `<li>
      <span class="course"><span class="course-no">${String(i + 1).padStart(2, "0")}</span>${esc(m.course)}</span>
      <strong>${esc(m.name)}</strong>
      ${m.description ? `<span class="dish-note">${esc(m.description)}</span>` : ""}
    </li>`).join("");
  f("menu-empty").hidden = d.menu.length > 0;
}

function dates(list) {
  f("dates").innerHTML = list.map((d) => `<li class="date-row${d.seatsLeft ? "" : " is-sold"}">
      <div><strong>${d.date}</strong><span>${d.time} Dubai time · ${esc(d.venue)}</span></div>
      <div class="date-row-meta">
        <span>${d.seatsLeft ? `${aed(d.priceFils)} · ${seatsText(d.seatsLeft)} left` : "Sold out"}</span>
        ${d.seatsLeft ? `<a class="btn btn-ghost" href="${reserveUrl(d)}" data-checkout data-short aria-label="${reserveLabel()} for ${d.date}">${previewCheckout ? "Preview" : "Reserve"}</a>` : ""}
      </div>
    </li>`).join("");
  f("dates-empty").hidden = list.length > 0;
}

function noMenu(text) {
  f("menu-label").textContent = "The menu";
  f("menu-heading").textContent = "Coming soon";
  f("menu-empty").textContent = text;
  f("menu-empty").hidden = false;
}

// Leaving for checkout from Dates (or The Next Table) records that section in the address, so the browser's Back
// returns to it once the list has loaded again.
document.addEventListener("click", (e) => {
  const a = e.target.closest("a[data-checkout]"), section = a?.closest("section[id]");
  if (section) history.replaceState(null, "", `#${section.id}`);
});
// The list loads after the page, so the browser's own scroll restoration can't land on it; take over for these two.
const returning = ["#dates", "#next-table"].includes(location.hash);
if (returning) history.scrollRestoration = "manual";
const returnTo = () => { if (returning) document.querySelector(location.hash).scrollIntoView({ behavior: "instant" }); };

// "The evening": the host's album, as published (the API already leaves out photos awaiting guest/team permission).
const FRAME_CROP = { dsc05402: "50% 45%", dsc05394: "50% 55%", dsc05418: "50% 62%", dsc05437: "50% 60%" };
const LANDSCAPE = new Set(["dsc05384"]);
const srcset = (path) => [480, 800, 1200].map((w) => `${path}-${w}.webp ${w}w`).join(", ");
fetch("/api/album")
  .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`Album request failed (${r.status})`))))
  .then(({ photos, fixed }) => {
    // Fixed photos: the server picks the approved original or its substitute; lazy loading and sizes are kept.
    for (const [slot, p] of Object.entries(fixed)) {
      const img = document.querySelector(`[data-slot="${slot}"]`);
      if (!img) continue;
      Object.assign(img, { alt: p.alt, srcset: srcset(p.path), src: `${p.path}.jpg` });
      img.hidden = false;
    }
    if (!photos.length) return; // "The evening" and its nav link stay hidden
    const ol = f("frames");
    ol.style.setProperty("--n", photos.length);
    ol.innerHTML = photos.map((p, i) => `<li class="frame" style="--i: ${i}">
        <img src="${p.path}.jpg" srcset="${srcset(p.path)}"
             sizes="(min-width: 900px) 72vw, ${LANDSCAPE.has(p.file) ? "max(90vw, 108vh)" : "max(90vw, 48vh)"}"
             alt="${esc(p.alt)}" loading="lazy" style="object-position: ${FRAME_CROP[p.file] ?? "50% 50%"}">
        ${p.caption ? `<p><span class="frame-no">${String(i + 1).padStart(2, "0")}</span> ${esc(p.caption)}</p>` : ""}
      </li>`).join("");
    f("evening").hidden = false;
    f("evening-link").hidden = false;
  })
  .catch((e) => console.error(e)); // the rest of the page doesn't depend on the album

Promise.all([loadDinners(), loadConfig()])
  .then(([list, config]) => {
    previewCheckout = config.payments !== true;
    f("reserve").textContent = reserveLabel();
    f("preview-note").hidden = !previewCheckout;
    dates(list);
    const next = list.find((d) => d.seatsLeft > 0);
    if (next) nextTable(next);
    else if (list.length) noTable("Every upcoming dinner is sold out.", "New dates are added here as soon as they open. The dates below show what is coming up.");
    else noTable("No dinners are open for booking right now.", "New dates are added here as soon as they open.");
    const shown = next ?? list[0];
    if (shown) {
      f("setting-venue").textContent = shown.venue;
      menu(shown);
    } else noMenu("The menu is shared when the next dinner is announced.");
    returnTo();
  })
  .catch((e) => {
    console.error(e);
    noTable("Dinner details are unavailable right now.", "Please try again shortly.");
    dates([]);
    f("dates-empty").textContent = "Dinner dates are unavailable right now. Please try again shortly.";
    noMenu("The menu is shared when the next dinner is announced.");
  });
