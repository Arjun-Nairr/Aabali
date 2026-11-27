// Homepage: the opening-screen link, The Next Table, the setting's venue, the menu and the upcoming list all come
// from /api/dinners (Neon). The Next Table leads with the next dinner that still has seats.
const f = (k) => document.querySelector(`[data-f="${k}"]`);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const reserveUrl = (d) => `checkout.html?dinner=${d.id}`;
const seatsText = (n) => `${n} ${n === 1 ? "seat" : "seats"}`;
const dayParts = (iso) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Dubai", weekday: "long", day: "numeric", month: "long" })
    .formatToParts(new Date(iso)).map((x) => [x.type, x.value]));
  return { day: p.day, rest: `${p.weekday} ${p.month}` };
};

f("policy").textContent = SITE.cancellationPolicy;
f("seat-cap").textContent = `Up to ${SITE.seatCap} seats in one booking, with a name and dietary details for each guest. You don’t have to attend to book for others.`;

function nextTable(d) {
  const { day, rest } = dayParts(d.startsAt);
  f("day").textContent = day;
  f("month").textContent = rest;
  document.querySelector("#nt-heading").setAttribute("aria-label", d.date); // read as one date, not "12 Saturday December"
  f("time").textContent = `${d.time}, one sitting`;
  f("venue").textContent = d.venue;
  f("price").textContent = `${aed(d.priceFils)} per seat, paid at booking`;
  f("left").textContent = `${d.seatsLeft} of ${d.capacity} left`;
  f("reserve").href = reserveUrl(d);
  document.querySelector(".nt-book").hidden = false;
  const chip = f("chip");
  chip.innerHTML = `<span>Next table</span> <strong>${esc(d.date)}</strong> <span>${seatsText(d.seatsLeft)} left</span> <span aria-hidden="true">→</span>`;
  chip.href = "#next-table";
  chip.hidden = false;
}

// Nothing bookable: say why in The Next Table and on the opening screen, without a reserve button.
function noTable(message, detail) {
  f("day").textContent = "";
  f("month").textContent = message;
  f("status").textContent = detail;
  f("status").hidden = !detail;
  const chip = f("chip");
  chip.innerHTML = `<span>${esc(message)}</span>`;
  chip.href = "#dates";
  chip.hidden = false;
}

function menu(d) {
  f("menu-label").textContent = d.menuConfirmed ? "The menu" : "Sample menu";
  f("menu-heading").textContent = d.date;
  f("menu").innerHTML = d.menu.map((m, i) => `<li>
      <span class="course"><span class="course-no">${String(i + 1).padStart(2, "0")}</span>${esc(m.course)}</span>
      <strong>${esc(m.name)}</strong>
      ${m.description ? `<span class="dish-note">${esc(m.description)}</span>` : ""}
    </li>`).join("");
  f("menu-empty").hidden = d.menu.length > 0;
}

function dates(list) {
  f("dates").innerHTML = list.map((d) => `<li class="date-row${d.seatsLeft ? "" : " is-sold"}">
      <div><strong>${d.date}</strong><span>${d.time} · ${esc(d.venue)}</span></div>
      <div class="date-row-meta">
        <span>${d.seatsLeft ? `${aed(d.priceFils)} · ${seatsText(d.seatsLeft)} left` : "Sold out"}</span>
        ${d.seatsLeft ? `<a class="btn btn-ghost" href="${reserveUrl(d)}" aria-label="Reserve seats for ${d.date}">Reserve</a>` : ""}
      </div>
    </li>`).join("");
  f("dates-empty").hidden = list.length > 0;
}

function noMenu(text) {
  f("menu-label").textContent = "The menu";
  f("menu-heading").textContent = "The menu";
  f("menu-empty").textContent = text;
  f("menu-empty").hidden = false;
}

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

loadDinners()
  .then((list) => {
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
  })
  .catch((e) => {
    console.error(e);
    noTable("Dinner details are unavailable right now.", "Please try again shortly.");
    dates([]);
    f("dates-empty").textContent = "Dinner dates are unavailable right now. Please try again shortly.";
    noMenu("The menu is shared when the next dinner is announced.");
  });

// Keyboard focus inside the opening scene (hero links, next-table link) returns the page to the top, where the scene
// is fully visible, so a focused link is never invisible mid-transition. Only matters when the transition is active.
const motion = matchMedia("(prefers-reduced-motion: no-preference)").matches && CSS.supports("animation-timeline: view()");
if (motion) {
  document.querySelector(".hero").addEventListener("focusin", () => { if (scrollY > 0) scrollTo({ top: 0, behavior: "instant" }); });
}
