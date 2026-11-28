// Desktop zoom-out check (Ticket 12 correction block). Opens pages in headless Microsoft Edge at a laptop and a desktop
// window with Edge's own page zoom set to 80%, 67% and 50% (the browser's default-zoom setting in a fresh profile, the
// same setting the zoom menu changes). Each run checks that zoom took effect (devicePixelRatio = zoom and CSS width =
// window ÷ zoom) before measuring.
// Measures horizontal overflow and off-screen controls, and saves screenshots. Read-only: it opens pages, signs in to the
// owner-test host stand-in by cookie, and changes nothing.
// Usage: node scripts/zoom-check.mjs [site=http://localhost:8797] [outDir]
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

const SITE = process.argv[2] ?? "http://localhost:8797";
const OUT = process.argv[3] ?? "review/ticket-12/zoom";
const EDGE = process.env.EDGE ?? "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
mkdirSync(OUT, { recursive: true });

const dinner = await fetch(`${SITE}/api/dinners`).then((r) => r.json()).then((d) => d.find((x) => x.venue.includes("DEV-OWNER-TEST")) ?? d[0]);
const PAGES = [
  ["home", "/", "#next-table"],
  ["checkout", `/checkout.html?dinner=${dinner.id}`, null],
  ["admin", "/admin/#bookings", null],
];
const WINDOWS = [["laptop", 1366, 768], ["desktop", 1920, 1080]];
const ZOOMS = [1, 0.8, 0.67, 0.5];

async function cdp(port) {
  for (let i = 0; i < 50; i++) {
    const list = await fetch(`http://127.0.0.1:${port}/json`).then((r) => r.json()).catch(() => null);
    const page = list?.find((t) => t.type === "page");
    if (page) {
      const ws = new WebSocket(page.webSocketDebuggerUrl);
      await new Promise((r) => (ws.onopen = r));
      let id = 0; const wait = new Map();
      ws.onmessage = (m) => { const d = JSON.parse(m.data); wait.get(d.id)?.(d); wait.delete(d.id); };
      return (method, params = {}) => new Promise((r) => { wait.set(++id, r); ws.send(JSON.stringify({ id, method, params })); })
        .then((d) => { if (d.error) throw new Error(`${method}: ${d.error.message}`); return d.result; });
    }
    await sleep(200);
  }
  throw new Error("Edge did not start");
}

const MEASURE = `(() => {
  const vw = innerWidth, sw = document.documentElement.scrollWidth;
  const off = [...document.querySelectorAll("a, button, input, select, textarea")].filter((e) => {
    const r = e.getBoundingClientRect(), s = getComputedStyle(e);
    return r.width && s.visibility !== "hidden" && !e.closest("[hidden]") && (r.right > vw + 1 || r.left < -1);
  }).map((e) => (e.textContent || e.name || e.tagName).trim().slice(0, 40));
  const nt = document.querySelector(".nt-book"), grid = document.querySelector(".nt-grid"), photo = document.querySelector(".nt-photo");
  const fs = (s) => document.querySelector(s) && getComputedStyle(document.querySelector(s)).fontSize;
  return { cssWidth: vw, dpr: devicePixelRatio, overflowX: sw > vw + 1 ? sw - vw : 0, offScreenControls: off,
    nextTable: nt ? { metaPx: fs(".nt-meta"), pricePx: fs('[data-f="price"]'), reserveHeight: Math.round(document.querySelector(".nt-book .btn").getBoundingClientRect().height),
      photoGap: Math.round(photo.getBoundingClientRect().left - grid.getBoundingClientRect().right), rightMargin: Math.round(vw - photo.getBoundingClientRect().right) } : undefined };
})()`;

const results = [];
let port = 9333;
for (const [win, w, h] of WINDOWS) for (const z of ZOOMS) {
  const p = port++;
  const profile = `${process.env.TEMP}/aabali-zoom-${p}`;
  rmSync(profile, { recursive: true, force: true });
  mkdirSync(`${profile}/Default`, { recursive: true });
  // Chromium zoom levels are powers of 1.2: 80% = 1.2^-1.22.
  writeFileSync(`${profile}/Default/Preferences`, JSON.stringify({ partition: { default_zoom_level: { x: Math.log(z) / Math.log(1.2) } } }));
  const edge = spawn(EDGE, ["--headless=new", "--disable-gpu", "--hide-scrollbars", `--remote-debugging-port=${p}`,
    `--user-data-dir=${profile}`, "about:blank"], { stdio: "ignore" });
  try {
    const send = await cdp(p);
    const { targetInfos } = await send("Target.getTargets");
    const { windowId } = await send("Browser.getWindowForTarget", { targetId: targetInfos.find((t) => t.type === "page").targetId });
    await send("Browser.setWindowBounds", { windowId, bounds: { width: w, height: h } });
    await send("Network.enable");
    await send("Network.setCookie", { name: "owner_test", value: "host", domain: "localhost", path: "/", httpOnly: true });
    await send("Page.enable");
    for (const [name, path, anchor] of PAGES) {
      await send("Page.navigate", { url: SITE + path });
      await sleep(2500);
      if (anchor) { await send("Runtime.evaluate", { expression: `document.querySelector("${anchor}").scrollIntoView()` }); await sleep(600); }
      const { result } = await send("Runtime.evaluate", { expression: MEASURE, returnByValue: true });
      const shot = await send("Page.captureScreenshot", { format: "jpeg", quality: 70 });
      const file = `${win}-${Math.round(z * 100)}-${name}.jpg`;
      writeFileSync(`${OUT}/${file}`, Buffer.from(shot.data, "base64"));
      const v = result.value, zoomed = Math.abs(v.dpr - z) < 0.01 && Math.abs(v.cssWidth * z - w) < 40;
      results.push({ window: `${win} ${w}×${h}`, zoom: `${Math.round(z * 100)}%`, page: name, file, zoomApplied: zoomed, ...v });
    }
  } finally { edge.kill(); }
}
writeFileSync(`${OUT}/results.json`, JSON.stringify(results, null, 2));
let bad = 0;
for (const r of results) {
  const ok = r.zoomApplied && !r.overflowX && !r.offScreenControls.length;
  if (!ok) bad++;
  console.log(`${ok ? "✓" : "✗"} ${r.window} at ${r.zoom} (${r.cssWidth} CSS px, dpr ${r.dpr}) ${r.page}${r.zoomApplied ? "" : " ZOOM NOT APPLIED"}${r.overflowX ? ` overflow ${r.overflowX}px` : ""}${r.offScreenControls.length ? ` off-screen: ${r.offScreenControls.join(", ")}` : ""}${r.nextTable ? ` · details ${r.nextTable.metaPx}, price ${r.nextTable.pricePx}, Reserve ${r.nextTable.reserveHeight}px, photo gap ${r.nextTable.photoGap}px` : ""}`);
}
console.log(bad ? `${bad} problems` : `All ${results.length} combinations clean`);
process.exit(bad ? 1 : 0);
