// Local end-to-end test for the owner (book, mock pay, inbox, Manage Booking, cancel, refund, host dashboard).
// Starts one stand-in server on 8800 (Ziina payments and refunds, Resend with a browsable inbox, host sign-in) and the
// real Worker on 8797 pointed at it, on the dev database. Nothing reaches Ziina or Resend: the Worker gets stand-in URLs
// and keys. Adds one dedicated DEV-OWNER-TEST dinner (once) and never deletes anything. Usage: npm run owner:test
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { neon } from "@neondatabase/serverless";

const vars = Object.fromEntries(readFileSync(new URL("../.dev.vars", import.meta.url), "utf8")
  .split(/\r?\n/).filter((l) => /^\w+=/.test(l)).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).trim()]));
const sql = neon(vars.DATABASE_URL);
// OWNER_TEST_PORT / OWNER_STUB_PORT run a second instance beside the owner's (e.g. to check a restart).
const PORT = process.env.OWNER_TEST_PORT || "8797", STUB_PORT = process.env.OWNER_STUB_PORT || "8800";
const SITE = `http://localhost:${PORT}`, STUB = `http://127.0.0.1:${STUB_PORT}`;
const VENUE = "DEV-OWNER-TEST · Mishka";

let [dinner] = await sql.query("select id from dinners where venue = $1", [VENUE]);
if (!dinner) [dinner] = await sql.query(
  `insert into dinners (starts_at, venue, address, capacity, price_fils, arrival_details, status)
   values ('2027-01-30T19:30:00+04:00', $1, 'DEV-OWNER-TEST, Mishka, Al Quds Street, Dubai', 10, 25000,
           'Development data: arrive from 7:15 pm; parking at the side entrance.', 'published') returning id`, [VENUE]);

const intents = new Map(), refunds = new Map(), emails = [];
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
const aed = (f) => `AED ${(f / 100).toFixed(2)}`;
const page = (title, body) => `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title><style>body{font:16px/1.5 system-ui,sans-serif;max-width:640px;margin:0 auto;padding:24px 16px;background:#f5efe5;color:#1a1613}
a,button{color:#9e1b1b}button{font:inherit;padding:12px 20px;margin:8px 8px 0 0;border:0;border-radius:6px;background:#9e1b1b;color:#fff;cursor:pointer}
button.ghost{background:#fff;color:#1a1613;border:1px solid #c9bda9}li{margin:10px 0}small{color:#5c544b}.tag{background:#1a1613;color:#fff;padding:2px 8px;border-radius:4px;font-size:13px}</style>
<p><span class="tag">Local stand-in · no real payment or email</span></p>${body}`;

createServer(async (req, res) => {
  let raw = "";
  for await (const c of req) raw += c;
  const url = new URL(req.url, STUB), p = url.pathname;
  const send = (status, body, type = "application/json", headers = {}) =>
    res.writeHead(status, { "content-type": type, ...headers }).end(typeof body === "string" ? body : JSON.stringify(body));

  // Ziina API stand-in (payment intents and refunds), called by the Worker.
  if (p === "/ziina/payment_intent" && req.method === "POST") {
    // Random, so intents made after a restart never repeat an id kept in Neon (payments.ziina_id is unique).
    const b = JSON.parse(raw), id = `pi_owner_${randomUUID()}`;
    const intent = { id, amount: b.amount, currency_code: b.currency_code, status: "requires_payment_instrument",
      redirect_url: `${STUB}/pay/${id}`, message: b.message, success_url: b.success_url, cancel_url: b.cancel_url };
    intents.set(id, intent);
    return send(200, intent);
  }
  if (p.startsWith("/ziina/payment_intent/")) {
    const i = intents.get(decodeURIComponent(p.slice(22)));
    return i ? send(200, i) : send(404, {});
  }
  if (p === "/ziina/refund" && req.method === "POST") {
    const b = JSON.parse(raw);
    const r = refunds.get(b.id) ?? { id: b.id, payment_intent_id: b.payment_intent_id, amount: b.amount,
      currency_code: b.currency_code, status: "completed", created_at: String(Date.now()), error: null };
    refunds.set(b.id, r);
    return send(200, r);
  }
  if (p.startsWith("/ziina/refund/")) {
    const r = refunds.get(decodeURIComponent(p.slice(14)));
    return r ? send(200, r) : send(400, { code: "REFUND_NOT_FOUND", message: "We are unable to find this refund." });
  }

  // Mock Ziina checkout page the buyer is sent to.
  const pay = /^\/pay\/([\w-]+)(\/(complete|cancel))?$/.exec(p);
  if (pay) {
    const i = intents.get(pay[1]);
    if (!i) return send(404, page("Not found", "<h1>Payment not found</h1><p>The stand-in restarted, so start a new booking.</p>"), "text/html");
    if (pay[3] === "complete" && req.method === "POST") { i.status = "completed"; return send(303, "", "text/plain", { location: i.success_url }); }
    if (pay[3] === "cancel" && req.method === "POST") return send(303, "", "text/plain", { location: i.cancel_url });
    return send(200, page("Mock Ziina payment", `<h1>Mock Ziina payment</h1><p>${esc(i.message)}</p><p><strong>${aed(i.amount)}</strong></p>
<p><small>This stands in for Ziina's payment page. Nothing is charged.</small></p>
<form method="post" action="/pay/${i.id}/complete" style="display:inline"><button>Pay ${aed(i.amount)} (mock)</button></form>
<form method="post" action="/pay/${i.id}/cancel" style="display:inline"><button class="ghost">Cancel and go back</button></form>`), "text/html");
  }

  // Resend stand-in: same idempotency key → same id, delivered once.
  if (p === "/resend/emails" && req.method === "POST") {
    const key = req.headers["idempotency-key"], prior = emails.find((e) => e.key === key);
    if (prior) return send(200, { id: prior.id });
    const body = JSON.parse(raw);
    emails.push({ id: `email_${emails.length + 1}`, key, body, at: new Date() });
    return send(200, { id: emails.at(-1).id });
  }
  // Test inbox.
  if (p === "/inbox" || p === "/") return send(200, page("Test inbox", `<h1>Test inbox</h1>
<p><small>Every email the Worker sends lands here instead of Resend. Refresh to see new ones. Cleared when the test stops.</small></p>
${emails.length ? `<ul>${emails.map((e, n) => ({ e, n })).reverse().map(({ e, n }) =>
  `<li><a href="/inbox/${n + 1}">${esc(e.body.subject)}</a><br><small>To ${esc(e.body.to)} · ${e.at.toLocaleTimeString("en-GB")}</small></li>`).join("")}</ul>`
  : "<p>No emails yet.</p>"}`), "text/html");
  const mail = /^\/inbox\/(\d+)$/.exec(p);
  if (mail && emails[mail[1] - 1]) {
    const b = emails[mail[1] - 1].body;
    return send(200, b.html ?? `<pre>${esc(b.text)}</pre>`, "text/html; charset=utf-8");
  }

  // Neon Auth stand-in for the host dashboard: any email and password signs in as the test host.
  const host = { user: { id: "owner-test-host", email: "host@example.test", name: "Test host" }, session: {} };
  if (p === "/auth/get-session") return send(200, /owner_test=host/.test(req.headers.cookie ?? "") ? host : null);
  if (p === "/auth/sign-in/email" || p === "/auth/sign-up/email")
    return send(200, host, "application/json", { "set-cookie": "owner_test=host; Path=/; HttpOnly; SameSite=Lax" });
  if (p === "/auth/sign-out") return send(200, { success: true }, "application/json", { "set-cookie": "owner_test=; Path=/; Max-Age=0" });
  send(404, {});
}).listen(+STUB_PORT, "127.0.0.1");

const v = { ZIINA_API_URL: `${STUB}/ziina`, ZIINA_API_KEY: "owner-test-key", ZIINA_TEST: "true", ZIINA_REFUNDS: "true",
  ZIINA_WEBHOOK_SECRET: "owner-test-webhook-secret", PUBLIC_PREVIEW: "false",
  RESEND_API_URL: `${STUB}/resend`, RESEND_API_KEY: "owner-test-key", HOST_NOTIFY_EMAIL: "host@example.test",
  SITE_URL: SITE, MANAGE_LINK_SECRET: "owner-test-link-secret-not-used-anywhere-else",
  NEON_AUTH_URL: `${STUB}/auth`, HOST_USER_IDS: "owner-test-host" };
// Own local state folder: wrangler instances sharing one (checks, a second instance) can lock it and crash a reload.
const worker = spawn("npx", ["wrangler", "dev", "--port", PORT, "--ip", "127.0.0.1", "--persist-to", `.wrangler/owner-test-${PORT}`,
  ...Object.entries(v).flatMap(([k, x]) => ["--var", `${k}:${x}`])], { shell: true, stdio: "inherit" });
process.on("SIGINT", () => { worker.kill(); process.exit(); });
console.log(`\nOwner test running.\n  Book:  ${SITE}/checkout.html?dinner=${dinner.id}\n  Inbox: ${STUB}/inbox\n  Host:  ${SITE}/admin/\n`);
