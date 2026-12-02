// Public Photo Album. To add a photo, add one entry below: its file name in public/assets/ (with the usual
// -480/-800/-1200 WebP copies beside the JPEG) and alt text describing it. The grid and the viewer pick it up.
// Only photos without guests or team go here (no permission needed); see PHOTO_LIBRARY in src/worker.js.
// `widths` is only for a photo whose WebP copies have other widths.
const PHOTOS = [
  { file: "dsc05399", alt: "A long candlelit table set for dinner, seen through an arch under strings of lights", widths: [1024, 1440, 2048] },
  { file: "dsc05402", alt: "A place setting with a printed card on the plate, candles and glasses" },
  { file: "dsc05390", alt: "The host smiling in her apron, holding two plates of baked pasta" },
  { file: "dsc05413", alt: "Rows of plates of stuffed vine leaves with lemon and pomegranate" },
  { file: "dsc05410", alt: "The long dinner table under strung lights, candles lit before guests arrive" },
  { file: "dsc05394", alt: "The host plating baked pasta onto rows of white plates" },
  { file: "dsc05437", alt: "Plates of crisp pastry rolls with pomegranate seeds" },
];

const grid = document.querySelector(".g-grid");
const viewer = document.querySelector(".viewer");
const big = viewer.querySelector("img");
const count = viewer.querySelector(".viewer-count");
const variant = (p, w) => `assets/${p.file}-${w}.webp`;
const widths = (p) => p.widths ?? [480, 800, 1200];
// Tile widths for the 2, 3 and 4 column grids (gallery.css); a last photo alone in its row spans it.
const sizes = (i) => {
  const lone = (cols) => i === PHOTOS.length - 1 && PHOTOS.length % cols === 1;
  return `(min-width: 1100px) ${lone(4) ? "100vw" : "25vw"}, (min-width: 700px) ${lone(3) ? "100vw" : "33vw"}, ${lone(2) ? "100vw" : "50vw"}`;
};

grid.innerHTML = PHOTOS.map((p, i) => `<li><button type="button" data-i="${i}" aria-label="Open photo ${i + 1} of ${PHOTOS.length}">
  <img src="assets/${p.file}.jpg" srcset="${widths(p).map((w) => `${variant(p, w)} ${w}w`).join(", ")}"
    sizes="${sizes(i)}" alt="${p.alt.replace(/"/g, "&quot;")}" loading="lazy" decoding="async">
</button></li>`).join("");

// Viewer: the largest copy, uncropped. Arrows or the buttons step (wrapping), Esc or × closes and focus returns to the
// photo last shown, a horizontal swipe steps on touch screens.
let at = 0;
function show(i) {
  at = (i + PHOTOS.length) % PHOTOS.length;
  const p = PHOTOS[at];
  big.src = variant(p, widths(p).at(-1));
  big.alt = p.alt;
  count.textContent = `${at + 1} / ${PHOTOS.length}`;
  const next = PHOTOS[(at + 1) % PHOTOS.length];
  new Image().src = variant(next, widths(next).at(-1)); // the next photo is ready when you step
}
grid.addEventListener("click", (e) => {
  const b = e.target.closest("[data-i]");
  if (b) { show(Number(b.dataset.i)); viewer.showModal(); }
});
viewer.addEventListener("close", () => grid.querySelector(`[data-i="${at}"]`).focus());
viewer.addEventListener("click", (e) => {
  const step = e.target.closest("[data-step]");
  if (step) show(at + Number(step.dataset.step));
  else if (e.target.closest("[data-close]") || e.target === viewer) viewer.close();
});
viewer.addEventListener("keydown", (e) => {
  if (e.key === "ArrowRight") show(at + 1);
  else if (e.key === "ArrowLeft") show(at - 1);
});

let startX = null, startY = 0;
viewer.addEventListener("pointerdown", (e) => { if (e.pointerType !== "mouse") { startX = e.clientX; startY = e.clientY; } });
viewer.addEventListener("pointerup", (e) => {
  if (startX === null) return;
  const dx = e.clientX - startX, dy = e.clientY - startY;
  startX = null;
  if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5) show(at + (dx < 0 ? 1 : -1));
});
viewer.addEventListener("pointercancel", () => { startX = null; });
