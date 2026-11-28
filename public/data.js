// Shared front-end helpers. Dinner data comes from the Worker (/api/dinners), backed by Neon.
window.SITE = {
  seatCap: 6,
  holdMinutes: 15,
  cancellationPolicy:
    "Cancel the full booking from your private booking link at least seven days before dinner for a refund. Sample policy text, to be confirmed by the host.",
};

window.aed = (fils) => "AED " + (fils / 100).toLocaleString("en-AE", { maximumFractionDigits: 2 });

// All dinner times are shown in Dubai time, whatever the visitor's own timezone.
const fmt = (opts) => new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Dubai", ...opts });
window.dubai = {
  date: (iso) => fmt({ weekday: "long", day: "numeric", month: "long" }).format(new Date(iso)),
  // Guest-facing dates carry the year, so December and January dinners can't be confused.
  dateYear: (iso) => `${dubai.date(iso)} ${fmt({ year: "numeric" }).format(new Date(iso))}`,
  time: (iso) => fmt({ hour: "numeric", minute: "2-digit", hour12: true }).format(new Date(iso)),
  ymd: (iso) => fmt({ year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(iso)).split("/").reverse().join("-"),
  hm: (iso) => fmt({ hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(iso)),
};

// Published, upcoming dinners with display strings added.
window.loadDinners = async () => {
  const r = await fetch("/api/dinners");
  if (!r.ok) throw new Error(`Dinners request failed (${r.status})`);
  return (await r.json()).map((d) => ({ ...d, date: dubai.dateYear(d.startsAt), time: dubai.time(d.startsAt) }));
};

// The seven-day rule (CANCEL_DAYS in src/worker.js): a full booking can be cancelled for a refund until seven days
// before dinner.
window.cancelBy = (iso) => new Date(new Date(iso).getTime() - 7 * 864e5);

// Server switches (payments on or off, preview), fetched once on the pages that ask for them.
let siteConfig;
window.loadConfig = () => (siteConfig ??= fetch("/api/config").then((r) => (r.ok ? r.json() : {})).catch(() => ({})));
