// Homepage: The Next Table, the menu and the upcoming list all come from /api/dinners (Neon).
// The Next Table leads with the next dinner that still has seats.
const f = (k) => document.querySelector(`[data-f="${k}"]`);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const reserveUrl = (d) => `checkout.html?dinner=${d.id}`;
const seatsText = (n) => `${n} ${n === 1 ? "seat" : "seats"}`;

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

// Every upcoming dinner: the date numeral (as in checkout's dinner card), the day, time and place, the seat meter (as in
// The Next Table) and Reserve. The dinner featured in The Next Table is marked, so the list reads as "this one, then these".
function dates(list, next) {
  f("dates").innerHTML = list.map((d) => `<li class="date-row${d.seatsLeft ? "" : " is-sold"}">
      <span class="date-day" aria-hidden="true">${dubai.day(d.startsAt)}</span>
      <div class="date-main"><strong>${d.date}${d === next ? ` <span class="date-tag">Next table</span>` : ""}</strong>
        <span>${d.time} Dubai time · ${esc(d.venue)}</span>
        <span class="date-seats">${d.seatsLeft ? `<span class="nt-meter" aria-hidden="true"><span style="width: ${Math.round((1 - d.seatsLeft / d.capacity) * 100)}%"></span></span>
          ${seatsText(d.seatsLeft)} left · ${aed(d.priceFils)}` : "Sold out"}</span></div>
      ${d.seatsLeft ? `<a class="btn ${d === next ? "btn-accent" : "btn-ghost"}" href="${reserveUrl(d)}" data-checkout data-short aria-label="Reserve seats for ${d.date}">Reserve</a>` : ""}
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
// The dinners and photos load after the page and push sections down, so the browser's own jump to a #section lands in the
// wrong place. Go there again when they have loaded, unless the guest has already moved on.
const returning = ["#dates", "#next-table", "#menu", "#questions"].includes(location.hash);
if (returning) history.scrollRestoration = "manual";
let moved = false;
for (const e of ["wheel", "touchstart", "keydown", "pointerdown"]) addEventListener(e, () => { moved = true; }, { once: true, passive: true });
const returnTo = () => { if (returning && !moved) document.querySelector(location.hash)?.scrollIntoView({ behavior: "instant" }); };

// Past dinners: the newest photos of the public Photo Album (/api/album `latest`, at most four, newest first), dealt as
// prints ahead of the place card. The album already leaves out unpublished photos and those awaiting permission.
const CROP = { dsc05410: "50% 30%", dsc05402: "50% 45%", dsc05394: "50% 55%", dsc05437: "50% 60%" };
const srcset = (path) => [480, 800, 1200].map((w) => `${path}-${w}.webp ${w}w`).join(", ");
const albumReady = fetch("/api/album")
  .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`Album request failed (${r.status})`))))
  .then(({ photos, latest, fixed }) => {
    // Fixed photos: the server picks the approved original or its substitute; lazy loading and sizes are kept.
    for (const [slot, p] of Object.entries(fixed)) {
      const img = document.querySelector(`[data-slot="${slot}"]`);
      if (!img) continue;
      Object.assign(img, { alt: p.alt, srcset: srcset(p.path), src: `${p.path}.jpg` });
      img.hidden = false;
    }
    const prints = latest.map((file) => photos.find((p) => p.file === file));
    if (!prints.length) return; // Past dinners stays hidden
    const deal = f("deal");
    deal.dataset.n = prints.length;
    deal.insertAdjacentHTML("afterbegin", prints.map((p) => `<span class="print"><img src="${p.path}.jpg" srcset="${srcset(p.path)}"
        sizes="(min-width: 700px) min(21vw, 252px), 50vw" alt="${esc(p.alt)}" loading="lazy" style="object-position: ${CROP[p.file] ?? "50% 50%"}"></span>`).join(""));
    f("past").hidden = false;
  })
  .catch((e) => console.error(e)); // the rest of the page doesn't depend on the album

const dinnersReady = loadDinners()
  .then((list) => {
    const next = list.find((d) => d.seatsLeft > 0);
    dates(list, next);
    if (next) nextTable(next);
    else if (list.length) noTable("Every upcoming dinner is sold out.", "New dates are added here as soon as they open. The dates below show what is coming up.");
    else noTable("No dinners are open for booking right now.", "New dates are added here as soon as they open.");
    const shown = next ?? list[0];
    if (shown) menu(shown);
    else noMenu("The menu is shared when the next dinner is announced.");
  })
  .catch((e) => {
    console.error(e);
    noTable("Dinner details are unavailable right now.", "Check your connection and try again.");
    f("status").insertAdjacentHTML("beforeend", ` <button type="button" class="link" onclick="location.reload()">Try again</button>`);
    dates([]);
    f("dates-empty").textContent = "Dinner dates are unavailable right now. Please try again shortly.";
    noMenu("The menu is unavailable right now.");
    f("menu-heading").textContent = "The menu";
  });
dinnersReady.then(returnTo);
Promise.all([albumReady, dinnersReady]).then(returnTo)
  .then(() => document.documentElement.classList.add("settled")); // from here, links scroll smoothly (styles.css)
