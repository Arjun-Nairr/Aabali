// Deploy preflight (audit #15). Checks, without deploying, that a named environment in wrangler.jsonc is safe:
//   preview:    payments off (PUBLIC_PREVIEW=true, ZIINA_TEST not "true"), no scheduled job, hold rate limit, secrets listed
//   production: scheduled job on, hold rate limit, secrets listed; says whether payments are off, test or live
// and, for both, that public/_headers forbids framing. Then `wrangler deploy --dry-run --env <env>` validates and bundles
// the Worker locally (nothing is uploaded). If you are logged in to Cloudflare it also lists which required secrets are
// missing on that environment; otherwise it says that step was skipped.
// Usage: npm run preflight -- --env preview|production
import { readFileSync } from "node:fs";
import { execSync } from "node:child_process";

const name = process.argv[process.argv.indexOf("--env") + 1];
if (!["preview", "production"].includes(name)) { console.error("Usage: npm run preflight -- --env preview|production"); process.exit(2); }
// wrangler.jsonc: drop whole-line // comments (strings like "*/30 * * * *" stay intact), then parse.
const config = JSON.parse(readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8").split(/\r?\n/)
  .filter((l) => !/^\s*\/\//.test(l)).join("\n").replace(/,(\s*[}\]])/g, "$1"));
const env = config.env?.[name];
const problems = [];
const need = (ok, msg) => { if (!ok) problems.push(msg); };

need(env, `wrangler.jsonc has no env.${name}`);
if (env) {
  const vars = env.vars ?? {};
  need(env.ratelimits?.some((r) => r.name === "HOLD_LIMITER"), "HOLD_LIMITER rate limit is missing (named environments don't inherit it)");
  need(Array.isArray(env.secrets?.required) && env.secrets.required.includes("MANAGE_LINK_SECRET"), "secrets.required must list the required secrets");
  if (name === "preview") {
    need(vars.PUBLIC_PREVIEW === "true", "preview must set PUBLIC_PREVIEW=true (payments off)");
    need(vars.ZIINA_TEST !== "true", "preview must not set ZIINA_TEST=true");
    need(vars.ZIINA_LIVE !== "true", "preview must not set ZIINA_LIVE=true");
    need(Array.isArray(env.triggers?.crons) && env.triggers.crons.length === 0, "preview must have no cron (no reminders or surveys from the preview)");
  } else {
    need(vars.PUBLIC_PREVIEW !== "true", "production must not set PUBLIC_PREVIEW");
    need(!(vars.ZIINA_TEST === "true" && vars.ZIINA_LIVE === "true"), "set ZIINA_TEST or ZIINA_LIVE, not both (both turns payments off)");
    need(vars.AUTO_DELETE === "true", "production must set AUTO_DELETE=true (checkout tells guests when their details are deleted)");
    need(env.triggers?.crons?.length > 0, "production needs the scheduled job (payment re-checks, emails)");
  }
}
const headers = readFileSync(new URL("../public/_headers", import.meta.url), "utf8");
need(/X-Frame-Options:\s*DENY/i.test(headers) && /frame-ancestors 'none'/.test(headers), "public/_headers must forbid framing");

for (const p of problems) console.log(`✗ ${p}`);
if (problems.length) process.exit(1);
console.log(`✓ env.${name}: configuration checks pass`);
const v = env.vars ?? {};
console.log(`  payments: ${v.PUBLIC_PREVIEW === "true" ? "off" : v.ZIINA_LIVE === "true" ? "LIVE, real money" : v.ZIINA_TEST === "true" ? "Ziina test mode, bookings are free" : "off"}`);
if (name === "production") console.log("  not checked here: the database tables, test bookings in it (npm run preview:audit -- --db <VAR>), the Ziina webhook and the email domain. See README, Launch.");

execSync(`npx wrangler deploy --dry-run --env ${name} --outdir .wrangler/preflight-${name}`, { stdio: "ignore" });
console.log(`✓ wrangler deploy --dry-run --env ${name}: config valid and Worker bundles (nothing uploaded)`);

try {
  const out = execSync(`npx wrangler secret list --env ${name} --format json`, { stdio: ["ignore", "pipe", "ignore"] }).toString();
  const have = new Set(JSON.parse(out).map((s) => s.name));
  const missing = env.secrets.required.filter((s) => !have.has(s));
  console.log(missing.length ? `✗ secrets missing on ${name}: ${missing.join(", ")}` : `✓ every required secret is set on ${name}`);
  if (missing.length) process.exit(1);
} catch {
  console.log(`- secret check skipped (not logged in to Cloudflare, or the ${name} Worker doesn't exist yet). Set: ${env.secrets.required.join(", ")}`);
}
