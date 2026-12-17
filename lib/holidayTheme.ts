// Holiday color themes: around each holiday the two offices trade their
// usual cream and black for the holiday's colors, the page takes a soft
// tint, accents go plain black and white, and a garland and a few icons come
// out (components/HolidayDecor.tsx). Decided by today's date in Eastern time
// on the server, once per page.
//
// How long: the Monday–Sunday week the holiday falls in. So Thanksgiving
// themes its own week and the next Monday is plain again; a holiday on a
// weekend themes the weekdays leading up to it. A holiday of several days
// themes each week it lands on a weekday (see themesWeek). Where two holidays share a week, the nearer one wins
// each day; on a holiday itself, a shorter holiday beats a longer one around
// it (Christmas Day inside Hanukkah), then the order listed below.
import { addDays } from "./date";
import type { Office } from "./types";

// Set by ?holiday=... (see components/HolidayProvider.tsx) to try a theme in
// one browser: a theme's key, or "none".
export const HOLIDAY_COOKIE = "holiday";

export type Garland =
  | { kind: "leaves" }
  | { kind: "lights"; colors: string[] }
  | { kind: "emoji"; items: string[] };

// dark: white text on it. pattern: a texture laid over the color (CSS
// background-image) on Home and the Me tab; see the pattern helpers below.
type OfficeColor = { bg: string; dark: boolean; pattern?: string };

type HolidayTheme = {
  name: string;
  // The first and last day of the holiday itself in a given year (one day
  // for most), or null if it doesn't fall in that year.
  days: (year: number) => [string, string] | null;
  pageBg: string; // the soft tint every page takes
  offBg: string; // a half with no office (the Me tab's blank days)
  BETHESDA: OfficeColor;
  GERMANTOWN: OfficeColor;
  garland: Garland;
  // A display font for the office names (a CSS variable from app/layout.tsx).
  font?: string;
  // Shown beside each office's heading on Home, cycling. "svg:..." names one
  // of the drawn icons in components/HolidayDecor.tsx; anything else is emoji.
  icons: Record<Office, string[]>;
  // Shown on the day itself only, not the rest of its week.
  onlyOnDay?: boolean;
};

const pad = (n: number) => String(n).padStart(2, "0");
const ymd = (y: number, m: number, d: number) => `${y}-${pad(m)}-${pad(d)}`;
const day = (m: number, d: number) => (y: number): [string, string] => [ymd(y, m, d), ymd(y, m, d)];

// A one-day observance moved off the weekend to the nearest weekday: a
// Saturday to the Friday before, a Sunday to the Monday after.
const weekdayNearest = (m: number, d: number) => (y: number): [string, string] => {
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0=Sun
  const date = addDays(ymd(y, m, d), dow === 6 ? -1 : dow === 0 ? 1 : 0);
  return [date, date];
};

// The fourth Thursday of November.
function thanksgiving(y: number): [string, string] {
  const first = new Date(Date.UTC(y, 10, 1)).getUTCDay(); // 0=Sun
  const d = ymd(y, 11, 1 + ((4 - first + 7) % 7) + 21);
  return [d, d];
}

// Western Easter Sunday (the anonymous Gregorian computus).
function easter(y: number): [string, string] {
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4;
  const f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31), date = ((h + l - 7 * m + 114) % 31) + 1;
  const s = ymd(y, month, date);
  return [s, s];
}

// The Gregorian day in year `y` that another calendar (Hebrew, Chinese,
// Islamic) calls month/day, found with the built-in calendar support.
const lookups = new Map<string, string | null>();
function inCalendar(y: number, calendar: string, month: string, date: string): string | null {
  const key = `${y}:${calendar}:${month}:${date}`;
  if (lookups.has(key)) return lookups.get(key)!;
  const fmt = new Intl.DateTimeFormat(`en-u-ca-${calendar}`, { month: calendar === "hebrew" ? "long" : "numeric", day: "numeric", timeZone: "UTC" });
  let found: string | null = null;
  for (let t = Date.UTC(y, 0, 1); new Date(t).getUTCFullYear() === y; t += 86400000) {
    const parts = Object.fromEntries(fmt.formatToParts(new Date(t)).map((p) => [p.type, p.value]));
    if (parts.month === month && parts.day === date) {
      found = new Date(t).toISOString().slice(0, 10);
      break;
    }
  }
  lookups.set(key, found);
  return found;
}
const span = (start: string | null, days: number): [string, string] | null => (start ? [start, addDays(start, days - 1)] : null);

// Diwali follows the Hindu lunisolar calendar, which browsers and servers
// don't carry; these are the published dates.
const DIWALI: Record<number, string> = {
  2026: "2026-11-08", 2027: "2027-10-29", 2028: "2028-10-17", 2029: "2029-11-05", 2030: "2030-10-26",
  2031: "2031-11-14", 2032: "2032-11-02", 2033: "2033-10-22", 2034: "2034-11-10", 2035: "2035-10-30",
};

// Textures for an office's color. Kept faint so the text on top still reads.
const svgUrl = (svg: string) => `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;

// Stripes of a translucent color over the office's own, as a small seamless
// tile (a gradient would restart at the edge of every block and leave seams).
// Diagonal: equal bands at 45 degrees across a square tile. Level: bands
// stacked down the page (the flag's stripes).
function stripes(color: string, direction: "diagonal" | "level" = "diagonal", size = 40): string {
  const half = size / 2;
  const shape =
    direction === "diagonal"
      ? `<path d="M0 ${half} L${half} 0 H${size} L0 ${size} Z M${half} ${size} L${size} ${half} V${size} Z" fill="${color}"/>`
      : `<rect width="${size}" height="${half}" fill="${color}"/>`;
  return svgUrl(`<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}">${shape}</svg>`);
}

// A loose scatter of emoji, each faint and turned a little.
function scatter(emoji: string[], opacity = 0.2, tile = 84): string {
  const spots = [
    [14, 20, -18], [52, 14, 22], [32, 50, 8], [70, 58, -30], [10, 74, 30], [58, 86, -10],
  ];
  const items = spots
    .map(([x, y, r], i) => `<text x="${x}" y="${y}" font-size="16" text-anchor="middle" transform="rotate(${r} ${x} ${y})" opacity="${opacity}">${emoji[i % emoji.length]}</text>`)
    .join("");
  return svgUrl(`<svg xmlns="http://www.w3.org/2000/svg" width="${tile}" height="${tile + 10}">${items}</svg>`);
}

// Falling snow: soft white snowflakes of a few sizes and a scatter of flakes.
const snowfall = (() => {
  const flake = (x: number, y: number, r: number, turn: number, opacity: number) =>
    `<g transform="translate(${x} ${y}) rotate(${turn})" stroke="white" stroke-width="${r > 6 ? 1.4 : 1.1}" stroke-linecap="round" opacity="${opacity}">${[0, 60, 120]
      .map((a) => `<line x1="0" y1="${-r}" x2="0" y2="${r}" transform="rotate(${a})"/>`)
      .join("")}${[0, 60, 120, 180, 240, 300]
      .map((a) => `<path d="M0 ${-r * 0.62} l${-r * 0.28} ${-r * 0.28} M0 ${-r * 0.62} l${r * 0.28} ${-r * 0.28}" transform="rotate(${a})" fill="none"/>`)
      .join("")}</g>`;
  const dots = [
    [8, 10, 1.3], [40, 30, 1], [70, 8, 1.6], [88, 44, 1.1], [20, 58, 1.5], [54, 74, 1], [80, 88, 1.4], [6, 90, 1], [46, 50, 0.9], [64, 34, 1.2],
  ]
    .map(([x, y, r]) => `<circle cx="${x}" cy="${y}" r="${r}" fill="white" opacity="0.3"/>`)
    .join("");
  return svgUrl(
    `<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96">${dots}${flake(24, 26, 8, 10, 0.28)}${flake(74, 62, 6, 25, 0.22)}${flake(34, 80, 4.5, 40, 0.26)}${flake(84, 16, 4, 5, 0.2)}</svg>`,
  );
})();

// Matzah: rows of little pricked dots between faint toasted lines.
const matzah = svgUrl(
  `<svg xmlns="http://www.w3.org/2000/svg" width="36" height="36"><path d="M0 18 H36" stroke="rgba(120,72,24,0.18)" stroke-width="3"/>${[6, 18, 30]
    .map((x) => `<circle cx="${x}" cy="8" r="1.2" fill="rgba(120,72,24,0.35)"/><circle cx="${x}" cy="28" r="1.2" fill="rgba(120,72,24,0.35)"/>`)
    .join("")}</svg>`,
);

export const HOLIDAY_THEMES = {
  christmas: {
    name: "Christmas",
    days: day(12, 25),
    pageBg: "#e8f0e6", offBg: "#d3e0d0",
    BETHESDA: { bg: "#b8312f", dark: true, pattern: stripes("rgba(255,255,255,0.24)") }, // red
    GERMANTOWN: { bg: "#1d6b3a", dark: true, pattern: snowfall }, // green, with falling snow
    font: "var(--font-christmas)",
    garland: { kind: "lights", colors: ["#ef4444", "#22c55e", "#facc15", "#3b82f6", "#f97316"] },
    icons: { BETHESDA: ["svg:tree", "🎁", "🍬", "⭐"], GERMANTOWN: ["svg:snowflake", "⛄", "🔔", "🦌"] },
  },
  hanukkah: {
    name: "Hanukkah", // eight days from 25 Kislev
    days: (y) => span(inCalendar(y, "hebrew", "Kislev", "25"), 8),
    pageBg: "#e2e9f7", offBg: "#cdd8ee",
    BETHESDA: { bg: "#ffffff", dark: false, pattern: scatter(["✡️"], 0.14) }, // white
    GERMANTOWN: { bg: "#1d4ed8", dark: true, pattern: scatter(["✨", "⭐"], 0.3) }, // blue
    garland: { kind: "lights", colors: ["#2563eb", "#e2e8f0", "#60a5fa", "#f8fafc", "#facc15"] },
    icons: { BETHESDA: ["🕎", "🕯️", "✡️"], GERMANTOWN: ["🍩", "🪙", "⭐"] },
  },
  newyear: {
    name: "New Year's",
    days: day(1, 1),
    pageBg: "#f4efe2", offBg: "#e4dcc8",
    BETHESDA: { bg: "#d4a72c", dark: false, pattern: scatter(["✨", "🎉"], 0.22) }, // gold
    GERMANTOWN: { bg: "#111111", dark: true, pattern: scatter(["✨", "🎊"], 0.28) }, // black
    garland: { kind: "lights", colors: ["#facc15", "#f8fafc", "#fbbf24", "#e5e7eb"] },
    icons: { BETHESDA: ["🎉", "🥂", "🎊"], GERMANTOWN: ["🎆", "✨", "🕛"] },
  },
  lunarnewyear: {
    name: "Lunar New Year", // 1st day of the 1st month
    days: (y) => span(inCalendar(y, "chinese", "1", "1"), 1),
    pageBg: "#fbe8d8", offBg: "#f1d3bb",
    BETHESDA: { bg: "#c62828", dark: true, pattern: scatter(["🏮", "🧧"], 0.2) }, // red
    GERMANTOWN: { bg: "#e0a800", dark: false, pattern: scatter(["🧧", "🍊"], 0.2) }, // gold
    garland: { kind: "emoji", items: ["🏮"] },
    icons: { BETHESDA: ["🧧", "🏮", "🐉"], GERMANTOWN: ["🍊", "🥟", "🎆"] },
  },
  valentines: {
    name: "Valentine's Day",
    days: day(2, 14),
    pageBg: "#fde7ef", offBg: "#f7cfdd",
    BETHESDA: { bg: "#f9a8c9", dark: false, pattern: scatter(["💕", "❤️"], 0.25) }, // pink
    GERMANTOWN: { bg: "#be123c", dark: true, pattern: scatter(["❤️", "💗"], 0.2) }, // red
    garland: { kind: "emoji", items: ["❤️", "💕"] },
    icons: { BETHESDA: ["💝", "🌹", "💌"], GERMANTOWN: ["❤️", "🍫", "💐"] },
  },
  stpatricks: {
    name: "St. Patrick's Day",
    days: day(3, 17),
    pageBg: "#e6f4e6", offBg: "#cfe6cf",
    BETHESDA: { bg: "#8fdca6", dark: false, pattern: scatter(["☘️", "🍀"], 0.22) }, // light green
    GERMANTOWN: { bg: "#15803d", dark: true, pattern: scatter(["☘️"], 0.2) }, // green
    garland: { kind: "emoji", items: ["☘️", "🍀"] },
    icons: { BETHESDA: ["☘️", "🌈", "🪙"], GERMANTOWN: ["🍀", "🎩", "🌈"] },
  },
  eid: {
    name: "Eid al-Fitr", // 1 Shawwal
    days: (y) => span(inCalendar(y, "islamic-umalqura", "10", "1"), 3),
    pageBg: "#eef2e4", offBg: "#dbe2cc",
    BETHESDA: { bg: "#d9b44a", dark: false, pattern: scatter(["🌙", "⭐"], 0.2) }, // gold
    GERMANTOWN: { bg: "#0f5e4a", dark: true, pattern: scatter(["⭐", "🌙"], 0.24) }, // deep green
    garland: { kind: "emoji", items: ["🌙", "⭐"] },
    icons: { BETHESDA: ["🌙", "🏮", "✨"], GERMANTOWN: ["⭐", "🕌", "🍬"] },
  },
  passover: {
    name: "Passover", // eight days from 15 Nisan
    days: (y) => span(inCalendar(y, "hebrew", "Nisan", "15"), 8),
    pageBg: "#f3ece0", offBg: "#e5d9c4",
    BETHESDA: { bg: "#e9d7b0", dark: false, pattern: matzah }, // matzah
    GERMANTOWN: { bg: "#7f1d1d", dark: true, pattern: scatter(["🍷"], 0.16) }, // wine
    garland: { kind: "emoji", items: ["🍷", "🫓"] },
    icons: { BETHESDA: ["🫓", "🌿", "✡️"], GERMANTOWN: ["🍷", "🥚", "🌸"] },
  },
  easter: {
    name: "Easter",
    days: easter,
    pageBg: "#f3ecfb", offBg: "#e4d8f4",
    BETHESDA: { bg: "#fde68a", dark: false, pattern: scatter(["🥚", "🌷"], 0.25) }, // pastel yellow
    GERMANTOWN: { bg: "#7c3aed", dark: true, pattern: scatter(["🐣", "🌸"], 0.22) }, // purple
    garland: { kind: "emoji", items: ["🥚", "🐣", "🌷"] },
    icons: { BETHESDA: ["🐣", "🥚", "🌷"], GERMANTOWN: ["🐰", "🌸", "🧺"] },
  },
  july4: {
    name: "Independence Day",
    days: day(7, 4),
    pageBg: "#eef2fa", offBg: "#d9e1f2",
    BETHESDA: { bg: "#b91c1c", dark: true, pattern: stripes("rgba(255,255,255,0.2)", "level", 24) }, // red
    GERMANTOWN: { bg: "#1e3a8a", dark: true, pattern: scatter(["⭐"], 0.32) }, // blue
    garland: { kind: "lights", colors: ["#dc2626", "#f8fafc", "#2563eb"] },
    icons: { BETHESDA: ["🎆", "🇺🇸", "🌭"], GERMANTOWN: ["🎇", "⭐", "🍔"] },
  },
  bossday: {
    name: "Boss's Day", // for Joanna; Oct 16 (or the nearest weekday), and only that day
    days: weekdayNearest(10, 16),
    onlyOnDay: true,
    pageBg: "#fce7f3", offBg: "#f5d0e6",
    BETHESDA: { bg: "#f472b6", dark: false, pattern: scatter(["💖", "🌸"], 0.22) }, // pink
    GERMANTOWN: { bg: "#7e22ce", dark: true, pattern: scatter(["👑", "✨"], 0.26) }, // purple
    garland: { kind: "lights", colors: ["#ec4899", "#a855f7", "#f9a8d4", "#c084fc", "#facc15"] },
    icons: { BETHESDA: ["💐", "💖", "🎀"], GERMANTOWN: ["👑", "☕", "🏆"] },
  },
  halloween: {
    name: "Halloween",
    days: day(10, 31),
    pageBg: "#fbe7d3", offBg: "#f1d1b2",
    BETHESDA: { bg: "#f97316", dark: false, pattern: scatter(["🎃", "🕸️"], 0.2) }, // orange
    GERMANTOWN: { bg: "#1f1033", dark: true, pattern: scatter(["🦇", "⭐"], 0.25) }, // midnight purple
    font: "var(--font-halloween)",
    garland: { kind: "emoji", items: ["🦇", "🎃"] },
    icons: { BETHESDA: ["🎃", "🍬", "🕸️"], GERMANTOWN: ["👻", "🦇", "🌙"] },
  },
  diwali: {
    name: "Diwali",
    days: (y) => span(DIWALI[y] ?? null, 1),
    pageBg: "#fbeeda", offBg: "#f1dcb9",
    BETHESDA: { bg: "#f59e0b", dark: false, pattern: scatter(["🪔", "🌼"], 0.2) }, // marigold
    GERMANTOWN: { bg: "#7e22ce", dark: true, pattern: scatter(["✨", "🪔"], 0.26) }, // deep purple
    garland: { kind: "lights", colors: ["#f59e0b", "#facc15", "#fb923c", "#fde68a"] },
    icons: { BETHESDA: ["🪔", "✨", "🌼"], GERMANTOWN: ["🎇", "🪔", "🍬"] },
  },
  thanksgiving: {
    name: "Thanksgiving",
    days: thanksgiving,
    pageBg: "#fcebcf", offBg: "#f2d9b0",
    BETHESDA: { bg: "#f2c14e", dark: false, pattern: scatter(["🍁", "🍂"], 0.24) }, // golden yellow
    GERMANTOWN: { bg: "#d9532b", dark: true, pattern: scatter(["🍁", "🍂"], 0.22) }, // red-orange
    font: "var(--font-harvest)",
    garland: { kind: "leaves" },
    icons: { BETHESDA: ["svg:turkey", "🥧", "🌽", "🍁"], GERMANTOWN: ["svg:pumpkin", "🍂", "🌰", "🍎"] },
  },
} satisfies Record<string, HolidayTheme>;

export type HolidayKey = keyof typeof HOLIDAY_THEMES;

export function holidayTheme(key: HolidayKey): HolidayTheme {
  return HOLIDAY_THEMES[key];
}

const dayNumber = (date: string) => Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8, 10))) / 86400000;

// The Monday on or before a day number (day 0, 1970-01-01, was a Thursday).
const weekMonday = (n: number) => n - ((n + 3) % 7);

type Occurrence = { key: HolidayKey; start: number; end: number };

// Every holiday falling in the given years, in date order.
function occurrences(years: number[]): Occurrence[] {
  const out: Occurrence[] = [];
  for (const key of Object.keys(HOLIDAY_THEMES) as HolidayKey[]) {
    for (const y of years) {
      const range = HOLIDAY_THEMES[key].days(y);
      if (range) out.push({ key, start: dayNumber(range[0]), end: dayNumber(range[1]) });
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

// Whether a holiday's days include a weekday (Mon–Fri) between from and to.
function hasWeekdayBetween(o: Occurrence, from: number, to: number): boolean {
  for (let n = Math.max(o.start, from); n <= Math.min(o.end, to); n++) if ((n + 3) % 7 < 5) return true;
  return false;
}

// Whether a holiday themes the week starting on `monday`. A one-day holiday
// (or one entirely on a weekend) themes the week it starts in, so a weekend
// holiday colors the weekdays before it. A longer one themes the weeks where
// it lands on a weekday: Hanukkah starting on a Saturday skips the week
// before and themes the week after.
function themesWeek(o: Occurrence, monday: number): boolean {
  const sunday = monday + 6;
  if (o.start > sunday || o.end < monday) return false;
  if (o.start === o.end || !hasWeekdayBetween(o, o.start, o.end)) return o.start >= monday;
  return hasWeekdayBetween(o, monday, monday + 4);
}

// A holiday's theme switched off early one year: from that day (midnight
// Eastern) on, that year's run of it is plain. Hanukkah 2026 ran Dec 5-12,
// but the office wanted it off from Monday Dec 7.
const ENDED_EARLY: { key: HolidayKey; from: string }[] = [{ key: "hanukkah", from: "2026-12-07" }];

function endedEarly(o: Occurrence, today: number): boolean {
  return ENDED_EARLY.some((e) => {
    const from = dayNumber(e.from);
    // The same run of the holiday: the cutoff falls within a couple of
    // weeks of it (its themed weeks), and today is on or after the cutoff.
    return e.key === o.key && today >= from && from >= o.start - 14 && from <= o.end + 14;
  });
}

// A holiday's theme run by hand over set days (inclusive, Eastern), ahead
// of everything else. Christmas 2026 was wanted from Thursday Dec 17 through
// Sunday Dec 27, two days after Christmas, not just its own week.
const EXTRA_RUNS: { key: HolidayKey; from: string; to: string }[] = [{ key: "christmas", from: "2026-12-17", to: "2026-12-27" }];

// The holiday theme for a given day (YYYY-MM-DD), or null on an ordinary day.
export function holidayFor(date: string): HolidayKey | null {
  const extra = EXTRA_RUNS.find((r) => r.from <= date && date <= r.to);
  if (extra) return extra.key;
  const year = Number(date.slice(0, 4));
  const today = dayNumber(date);
  const all = occurrences([year - 1, year, year + 1]).filter((o) => !endedEarly(o, today));
  const order = Object.keys(HOLIDAY_THEMES);

  // On a holiday itself: the shortest one that day, then list order.
  const on = all.filter((o) => o.start <= today && today <= o.end);
  if (on.length > 0) {
    on.sort((a, b) => a.end - a.start - (b.end - b.start) || order.indexOf(a.key) - order.indexOf(b.key));
    return on[0].key;
  }

  // Otherwise: a holiday that themes this Monday–Sunday week. If two do, the
  // nearer one, a tie going to the coming one, then list order.
  const monday = weekMonday(today);
  const distance = (o: Occurrence) => (o.start > today ? o.start - today : today - o.end);
  const inWeek = all.filter((o) => !(HOLIDAY_THEMES[o.key] as HolidayTheme).onlyOnDay && themesWeek(o, monday));
  inWeek.sort(
    (a, b) =>
      distance(a) - distance(b) ||
      Number(b.start > today) - Number(a.start > today) ||
      order.indexOf(a.key) - order.indexOf(b.key),
  );
  return inWeek[0]?.key ?? null;
}

export function isHolidayKey(value: string | undefined | null): value is HolidayKey {
  return Boolean(value) && Object.prototype.hasOwnProperty.call(HOLIDAY_THEMES, value!);
}

// Whether an office's color is dark (white text) under a theme. Without a
// holiday, Germantown is the black side and Bethesda the cream one.
export function officeIsDark(holiday: HolidayKey | null, office: Office): boolean {
  return holiday ? HOLIDAY_THEMES[holiday][office].dark : office === "GERMANTOWN";
}

// The CSS variables a theme sets on the page (see app/globals.css for what
// each one colors). Black text on light colors, white on dark ones.
export function holidayCssVars(key: HolidayKey): Record<string, string> {
  const t: HolidayTheme = HOLIDAY_THEMES[key];
  const ink = (c: OfficeColor) => (c.dark ? "#ffffff" : "#111111");
  return {
    "--page-bg": t.pageBg,
    "--off-bg": t.offBg,
    "--bt-bg": t.BETHESDA.bg,
    "--bt-ink": ink(t.BETHESDA),
    "--gt-bg": t.GERMANTOWN.bg,
    "--gt-panel": t.GERMANTOWN.bg,
    "--gt-ink": ink(t.GERMANTOWN),
    "--bt-pattern": t.BETHESDA.pattern ?? "none",
    "--gt-pattern": t.GERMANTOWN.pattern ?? "none",
    ...(t.font ? { "--holiday-font": t.font } : {}),
  };
}

// How a closed holiday's cells look on the Schedule tab: the colors of the
// holiday theme around that day (both offices', blended), or null for a
// holiday with no theme of its own (they stay the usual purple).
export function holidayCellLook(date: string): { background: string; accent: string } | null {
  const key = holidayFor(date);
  if (!key) return null;
  const t = HOLIDAY_THEMES[key];
  return { background: `linear-gradient(135deg, ${t.BETHESDA.bg}, ${t.GERMANTOWN.bg})`, accent: t.GERMANTOWN.bg };
}
