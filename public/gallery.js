// Public Photo Album: the host's published photos (/api/album, managed in the admin's album view), in the host's order.
// Photos with guests or team appear only while their permission is confirmed; the homepage's Past dinners shows the
// newest four of the same photos. The page ends with the next dinner, so browsing leads to booking.
const grid = document.querySelector(".g-grid");
const note = document.querySelector(".g-note");
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const variant = (p, w) => `${p.path}-${w}.webp`;
let PHOTOS = [];
// Tile widths for the 2, 3 and 4 column grids (gallery.css); a last photo alone in its row spans it, and one with a single place beside it takes both.
const sizes = (i) => {
  const n = PHOTOS.length, last = i === n - 1;
  const vw = (cols) => `${last && n % cols === 1 ? 100 : last && cols > 2 && n % cols === cols - 1 ? Math.round(200 / cols) : Math.round(100 / cols)}vw`;
  return `(min-width: 1100px) ${vw(4)}, (min-width: 700px) ${vw(3)}, ${vw(2)}`;
};

fetch("/api/album", { signal: AbortSignal.timeout(20000) })
  .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`Album request failed (${r.status})`))))
  .then(({ photos }) => {
    PHOTOS = photos;
    grid.innerHTML = PHOTOS.map((p, i) => `<li><button type="button" data-i="${i}" aria-label="Open photo ${i + 1} of ${PHOTOS.length}">
      <img src="${p.path}.jpg" srcset="${[480, 800, 1200].map((w) => `${variant(p, w)} ${w}w`).join(", ")}"
        sizes="${sizes(i)}" alt="${esc(p.alt)}" loading="${i < 4 ? "eager" : "lazy"}" decoding="async">
    </button></li>`).join("");
    grid.hidden = !PHOTOS.length;
    note.hidden = PHOTOS.length > 0;
    note.textContent = "New photos are added after each dinner.";
  })
  .catch((e) => { console.error(e); grid.hidden = true; note.hidden = false; note.textContent = "The photos couldn’t be loaded right now. Please try again shortly."; });

// The closing band: the next dinner with seats, straight to checkout; otherwise the dates list on the homepage.
const f = (k) => document.querySelector(`[data-f="${k}"]`);
loadDinners().then((list) => {
  const d = list.find((x) => x.seatsLeft > 0);
  if (!d) return;
  f("next-date").textContent = d.date;
  f("next-meta").textContent = `${d.time} Dubai time · ${d.seatsLeft} of ${d.capacity} seats left · ${aed(d.priceFils)} per seat`;
  f("next-meta").hidden = false;
  Object.assign(f("next-cta"), { href: `checkout.html?dinner=${d.id}`, textContent: "Reserve seats" });
}).catch((e) => console.error(e)); // the band keeps its link to the dates list

// Viewer (viewer.js): the largest copy, uncropped.
const view = photoViewer({ count: () => PHOTOS.length, src: (i) => variant(PHOTOS[i], 1200), alt: (i) => PHOTOS[i].alt,
  opener: (i) => grid.querySelector(`[data-i="${i}"]`) });
grid.addEventListener("click", (e) => {
  const b = e.target.closest("[data-i]");
  if (b) view.open(Number(b.dataset.i));
});
