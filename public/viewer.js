// Full-size photo viewer shared by the Photo Album and the private dinner album: the page's native modal <dialog
// class="viewer"> (styles in gallery.css). Arrows or the buttons step (wrapping), Esc or × closes and focus returns to
// the photo last shown, a horizontal swipe steps on touch screens. The next photo is fetched ahead.
// o: { count(), src(i) -> url or Promise<url>, alt(i), opener(i) -> element to focus on close }
window.photoViewer = (o) => {
  const viewer = document.querySelector(".viewer"), big = viewer.querySelector("img"), count = viewer.querySelector(".viewer-count");
  let at = 0, asked = 0;
  async function show(i) {
    const n = o.count(), mine = ++asked;
    at = (i + n) % n;
    count.textContent = `${at + 1} / ${n}`;
    const src = await o.src(at);
    if (mine !== asked) return; // a later step won
    if (src) Object.assign(big, { src, alt: o.alt(at) });
    else { big.removeAttribute("src"); big.alt = "This photo didn’t load. Close it and try again."; } // never the previous photo under a new number
    Promise.resolve(o.src((at + 1) % n)).then((s) => { if (s) new Image().src = s; });
  }
  viewer.addEventListener("close", () => o.opener(at)?.focus());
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
  return { open: (i) => { show(i); viewer.showModal(); } };
};
