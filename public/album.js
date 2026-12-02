// Private dinner photo album. Opens only from the booking's album link: /album#<token>. The token stays in the fragment
// and goes to the API in a header, including for every image (fetched, then shown from memory), so no image has an
// address that works without the link. Anyone holding the link shares the booking's one photo. Only approved photos
// are shown; the holder's own submission appears as a status until the host approves it. Each photo expires 30 days
// after it is uploaded. Same night look and photo viewer (viewer.js) as the public Photo Album.
const main = document.querySelector("#album");
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const token = location.hash.slice(1);
const headers = { "x-album-token": token };
const longDate = (iso) => dubai.dateYear(iso);
// Deadlines are midnight Dubai time at the end of a day: name that last day, not the next one.
const kb = (n) => `${Math.max(1, Math.floor(n / 1024))} KB`;
const lastDay = (iso) => dubai.dateYear(new Date(Date.parse(iso) - 1).toISOString());
// What the uploader is told about their own photo, by its status.
const MINE_NOTE = {
  pending: "It stays private until the host approves it, so while it awaits review it shows here without the picture.",
  approved: "It’s in the album below for everyone from your dinner.",
  rejected: "The host didn’t add it to the album, so it stays private: only the host can see it.",
  removed: "The host took it out of the album, so it stays private: only the host can see it.",
};
const STATUS = { pending: "Awaiting review", approved: "In the album", rejected: "Not added", removed: "Taken out of the album" };
// A transparent pixel: an image tile shows its background colour until its photo arrives (no broken-image icon).
const BLANK = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
let view = null;
const queue = []; // { id, name, blob, publicOk, state: waiting | preparing | sending | done | error, message, retry }

const show = (title, html, eyebrow = "Your dinner album") => {
  main.innerHTML = `<p class="eyebrow">${eyebrow}</p><h1 tabindex="-1">${title}</h1>${html}`;
  main.querySelector("h1").focus({ preventScroll: true });
};
const invalid = () => show("This album link isn’t valid",
  `<p class="lede">Open the <strong>View or upload photos</strong> button in the email from A’abali after your dinner. If it still doesn’t work, contact us and quote the booking reference from that email.</p>
  <div class="pb-actions"><a class="btn btn-light btn-block" href="gallery">See the public Photo Album</a></div>`);

async function load() {
  if (!token) return invalid();
  const r = await fetch("/api/photo-album", { headers, signal: AbortSignal.timeout(15000) }).catch(() => null);
  const v = r ? await r.json().catch(() => null) : null;
  if (r?.status === 404) return invalid();
  if (r?.status === 410) return show("This album has closed", `<p class="pb-status">Closed</p><p class="lede">Each photo stays in a dinner’s private album for 30 days from the day it was uploaded, so this album closed after ${esc(lastDay(v.viewingClose))}.</p>
    <div class="pb-actions"><a class="btn btn-light btn-block" href="gallery">See the public Photo Album</a></div>`);
  if (r?.status === 503) return show("Photo sharing isn’t open yet", `<p class="lede">Please try this link again later.</p>`);
  if (!r?.ok || !v) return show("We couldn’t open your album", `<p class="lede">It didn’t load this time. Please check your connection and try again.</p>
    <div class="pb-actions"><button type="button" class="btn btn-accent btn-block" onclick="load()">Try again</button></div>`);
  view = v;
  page();
}

// Outcome first: how many photos and whether you can still add yours; then your photo, then the album.
function page() {
  const v = view, left = Math.max(0, v.allowance.max - v.allowance.used), n = v.album.length;
  show(`${dubai.date(v.startsAt)}`, `
    <p class="pb-status ${n ? "is-ok" : ""}">${n} ${n === 1 ? "photo" : "photos"} in the album${v.uploadsOpen && left ? " · you can add one" : ""}</p>
    <p class="lede">From your A’abali dinner on ${esc(longDate(v.startsAt))}. Photos appear here once the host has added them. Each photo stays for 30 days from the day it was uploaded.</p>
    ${v.uploadsOpen ? `<section class="pb-card" aria-labelledby="up-h">
      <h2 id="up-h">Add your photo</h2>
      <p>${left ? `Your booking can share one photo. Anyone you share this link with shares the same one. You can add it until the end of ${esc(lastDay(v.uploadsClose))}.`
        : "Your booking has shared its photo. Thank you!"}</p>
      ${left && !v.storageRoom ? `<p class="fine"><strong>The album can’t take more photos right now.</strong> Please try again in a few days.</p>`
        : left && v.storageRoom < v.maxBytes ? `<p class="fine">The album has room for a photo of up to ${kb(v.storageRoom)} right now; the page will try to shrink yours to fit.</p>` : ""}
      ${left ? `<label class="check"><input type="checkbox" id="public-ok">A’abali may also use this photo publicly, for example on the website (optional)</label>
      <p class="fine">Leave this unticked to share it only in your dinner’s private album. Only add a photo you took, and only if the people in it are happy to be shared.</p>
      <label class="pick"><input type="file" id="files" accept="image/*" ${!v.storageRoom || running ? "disabled" : ""}>
        <span class="btn btn-accent btn-block" aria-hidden="true">Choose a photo</span><span class="visually-hidden">Choose a photo to add</span></label>` : ""}
      <ul class="queue" id="queue"></ul>
    </section>` : `<p class="fine">Uploads ended after ${esc(lastDay(v.uploadsClose))}. The album stays open to view until the end of ${esc(lastDay(v.viewingClose))}.</p>`}
    ${v.mine.length ? `<section class="pb-section" aria-labelledby="mine-h"><h2 id="mine-h">Your photo</h2>
      <ul class="pb-mine-list">${v.mine.map((p) => `<li class="pb-mine"><div>${p.status === "approved" ? `<img src="${BLANK}" data-photo="${p.id}" alt="Your photo, in the album">` : `<span class="ph" aria-hidden="true"></span>`}</div>
        <div><p><strong>${STATUS[p.status]}</strong>${p.publicOk ? " · public use allowed" : ""}</p><p class="fine">${MINE_NOTE[p.status]}</p>
        <p class="fine">Kept until ${esc(longDate(p.expiresAt))}, 30 days after it was uploaded.</p></div></li>`).join("")}</ul></section>` : ""}
    <section class="pb-section" aria-labelledby="album-h"><h2 id="album-h">The album</h2>
      ${n ? `<ul class="pb-grid">${v.album.map((p, i) => `<li><button type="button" data-open="${i}" aria-label="Open photo ${i + 1} of ${n}"><img src="${BLANK}" data-photo="${p.id}" alt="Photo ${i + 1} from the dinner"></button></li>`).join("")}</ul>`
        : `<p class="g-note">No photos in the album yet.${v.uploadsOpen ? " Photos you and others from the dinner add appear here once the host has looked at them." : ""}</p>`}
    </section>
    <p class="fine" style="margin-top:40px">Private to this dinner (booking ${esc(v.reference)}). Looking for more? <a href="gallery">See the public Photo Album</a>.</p>`);
  drawQueue();
  const input = main.querySelector("#files");
  if (input) input.onchange = () => { add([...input.files]); input.value = ""; };
  near.disconnect();
  for (const img of main.querySelectorAll("img[data-photo]")) near.observe(img);
}

// Images come through the API with the link's header, so they are fetched and shown from memory: each one as it comes
// within a screen or so of the viewport. A photo that fails offers Try again in its tile; a failure isn't remembered.
const blobs = new Map();
function image(id) {
  if (!blobs.has(id)) {
    const p = fetch(`/api/photo-album/photos/${id}`, { headers }).then((r) => (r.ok ? r.blob() : null))
      .then((b) => b && URL.createObjectURL(b)).catch(() => null);
    p.then((src) => { if (!src) blobs.delete(id); });
    blobs.set(id, p);
  }
  return blobs.get(id);
}
const near = new IntersectionObserver((entries) => {
  for (const e of entries) if (e.isIntersecting) { near.unobserve(e.target); fill(e.target); }
}, { rootMargin: "400px 0px" });
async function fill(img) {
  const li = img.closest("li");
  li.querySelector(".img-failed")?.remove();
  const src = await image(img.dataset.photo);
  if (!img.isConnected) return false;
  if (src) { img.src = src; return true; }
  li.insertAdjacentHTML("beforeend", `<p class="img-failed fine">This photo didn’t load. <button type="button" class="link" data-reload>Try again</button></p>`);
  return false;
}
main.addEventListener("click", async (e) => {
  const b = e.target.closest("[data-reload]");
  if (!b) return;
  const li = b.closest("li");
  b.disabled = true;
  b.textContent = "Loading…";
  // The same photo can show twice (your uploads and the album): retry every copy of it.
  const img = li.querySelector("img[data-photo]");
  const all = await Promise.all([...main.querySelectorAll(`img[data-photo="${img.dataset.photo}"]`)].map(fill));
  const ok = all.every(Boolean);
  (ok ? li.querySelector("button[data-open], img") : li.querySelector("[data-reload]"))?.focus({ preventScroll: true });
});
// The viewer (viewer.js), as on the public Photo Album: each photo through the API with the link's header.
const viewer = photoViewer({ count: () => view.album.length, src: (i) => image(view.album[i].id), alt: (i) => `Photo ${i + 1} from the dinner`,
  opener: (i) => main.querySelector(`[data-open="${i}"]`) });
main.addEventListener("click", (e) => {
  const b = e.target.closest("[data-open]");
  if (b) viewer.open(Number(b.dataset.open));
});

function add(files) {
  const publicOk = main.querySelector("#public-ok")?.checked ?? false;
  for (const f of files.slice(0, 1)) queue.push({ id: crypto.randomUUID(), name: f.name || "Photo", file: f, publicOk, state: "waiting" });
  main.querySelector("#files").disabled = true; // one photo per booking: no second choice while this one uploads
  drawQueue();
  run();
}

function drawQueue() {
  const ul = main.querySelector("#queue");
  if (!ul) return;
  const label = { waiting: "Waiting", preparing: "Preparing…", sending: "Uploading…", done: "Uploaded · awaiting review" };
  ul.innerHTML = queue.map((q, i) => `<li><span>${esc(q.name)}</span>
    ${q.state === "error" ? `${q.retry ? `<button type="button" class="link" data-retry="${i}">Try again</button>` : ""}<span class="is-error" role="alert">${esc(q.message)}</span>`
      : `<span class="muted">${label[q.state]}</span>`}</li>`).join("");
}
main.addEventListener("click", (e) => {
  const b = e.target.closest("[data-retry]");
  if (!b) return;
  queue[+b.dataset.retry].state = "waiting";
  drawQueue();
  run();
});

// Make a JPEG of at most maxBytes (512 KB) where the browser can read the photo, starting at 2048 px and stepping down
// in size and quality until it fits (this also leaves out the camera's location data). iPhone Safari reads HEIC, so
// iPhone photos arrive as JPEG. Otherwise the original goes, and the server checks it.
async function prepare(file, maxBytes) {
  try {
    const bmp = await createImageBitmap(file, { imageOrientation: "from-image" });
    let blob = null;
    for (const [px, quality] of [[2048, 0.82], [1600, 0.8], [1280, 0.78], [1024, 0.72], [800, 0.66], [640, 0.6]]) {
      const s = Math.min(1, px / Math.max(bmp.width, bmp.height));
      const c = Object.assign(document.createElement("canvas"), { width: Math.round(bmp.width * s), height: Math.round(bmp.height * s) });
      c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
      blob = await new Promise((r) => c.toBlob(r, "image/jpeg", quality));
      if (blob && blob.size <= maxBytes) break;
    }
    bmp.close?.();
    if (blob) return blob;
  } catch { /* not readable here: send the original */ }
  return file;
}

let running = false;
async function run() {
  if (running) return;
  running = true;
  for (let q; (q = queue.find((x) => x.state === "waiting")); ) {
    q.state = "preparing"; drawQueue();
    // Aim for whichever is smaller: 512 KB, or the room the album has left. A photo that fits is sent whatever its size.
    const target = Math.min(view.maxBytes, view.storageRoom);
    if (!q.blob || q.blob.size > target) q.blob = await prepare(q.file, target);
    if (q.blob.size > target) {
      Object.assign(q, { state: "error", retry: false, message: target < view.maxBytes
        ? `The album has room for a photo of up to ${kb(target)} right now, and this one is ${kb(q.blob.size)} even after resizing. Try a smaller photo, or try again in a few days.`
        : "This photo is too large to upload, even after resizing. Each photo can be up to 512 KB." });
      drawQueue(); continue;
    }
    q.state = "sending"; drawQueue();
    const r = await fetch("/api/photo-album/photos", { method: "POST", body: q.blob, signal: AbortSignal.timeout(90000),
      headers: { ...headers, "x-photo-id": q.id, "x-public-ok": String(q.publicOk), "content-type": q.blob.type || "application/octet-stream" } }).catch(() => null);
    const out = r ? await r.json().catch(() => null) : null;
    if (r?.ok) { q.state = "done"; if (out?.allowance) view = out; }
    else if (r?.status === 404) return invalid();
    else {
      // No answer or a server fault: retry with the same id (a resend of a saved photo never counts twice).
      // Refusals (one per booking, storage full, type, size) say why and offer no retry.
      Object.assign(q, { state: "error", retry: !r || r.status >= 500,
        message: out?.error ?? "The photo didn’t upload this time, and it hasn’t used your allowance. Check your connection and try again." });
      if (out?.allowance) view = out;
    }
    drawQueue();
  }
  running = false;
  page(); // allowance, your uploads
}

load();
