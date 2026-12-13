export const OFFICES = ["BETHESDA", "GERMANTOWN"] as const;
export type Office = (typeof OFFICES)[number];

export const HALVES = ["AM", "PM"] as const;
export type Half = (typeof HALVES)[number];

// Used only on absence records, meaning "both halves of the day"
export type AbsenceHalf = Half | "ALL";

export const ROLES = ["SCRIBE", "ROOMING", "XRAY"] as const;
export type Role = (typeof ROLES)[number];

export const STAFF_KINDS = ["SCRIBE", "GENERAL", "XRAY"] as const;
export type StaffKind = (typeof STAFF_KINDS)[number];

// Priority order for filling an open scribe slot (dedicated scribe absent) —
// most experienced first. Names, matched against Staff.name.
export const SCRIBE_PRIORITY = ["Reda", "Hope", "Emma", "Anna", "Jen", "Emily", "Ben"];

// Roughly how busy each provider's own patient load tends to be — used only
// to break a tie in the scribe autopopulate rules (lib/schedule.ts) when two
// offices are otherwise equally staffed: the freed-up scribe goes to
// whichever office has the busier doctor. Lower number = busier, but the gap
// is mild, not dramatic — even the busiest provider here sees something like
// 40ish patients a day against McCormick's 5-15, nothing like the tier gap
// might suggest. Fitzgibbons/Raffo/Christoforetti are effectively tied at the
// top; Gardiner/Feldman a clear step down; McCormick (and Brian, whose own
// patient load matches hers) cleanly at the bottom. Matched by substring
// against Provider.name, so "Dr. Christoforetti" matches "Christoforetti".
// Anyone not listed (e.g. Jessica) defaults to the bottom tier for lack of
// better data.
const BUSYNESS_TIERS: { tier: number; names: string[] }[] = [
  { tier: 1, names: ["Fitzgibbons", "Raffo", "Christoforetti"] },
  { tier: 2, names: ["Gardiner", "Feldman"] },
  { tier: 3, names: ["McCormick", "Brian"] },
];
const DEFAULT_BUSYNESS_TIER = 3;

export function providerBusynessTier(providerName: string): number {
  for (const { tier, names } of BUSYNESS_TIERS) {
    if (names.some((n) => providerName.includes(n))) return tier;
  }
  return DEFAULT_BUSYNESS_TIER;
}

// Roughly how many patients a provider in each busyness tier sees in one
// half-day — the weekly planner (lib/suggestedWeek.ts) splits rooming staff
// between the offices in proportion to this. Tier 1 tops out around 40ish a
// day; Gardiner/Feldman run about two-thirds of that (PatientCount history
// averages 17 and 10 a half); McCormick and Brian about 5.
const PATIENTS_PER_HALF_BY_TIER: Record<number, number> = { 1: 20, 2: 13, 3: 5 };

// Providers who mostly do telehealth: no in-office patients to staff for,
// except on Fridays (weekday 4), when they see patients in person.
const TELEHEALTH_EXCEPT_FRIDAY = ["Brian", "Jessica"];

// Providers who no longer get a scribe: the home page shows just their name,
// with no "OPEN" tag and no button to add one.
const NO_SCRIBE_PROVIDERS = ["Brian", "Jessica"];

export function providerTakesScribe(providerName: string): boolean {
  return !NO_SCRIBE_PROVIDERS.some((n) => providerName.includes(n));
}

export function expectedPatientsPerHalf(providerName: string, weekday: number | null): number {
  if (weekday !== 4 && TELEHEALTH_EXCEPT_FRIDAY.some((n) => providerName.includes(n))) return 0;
  return PATIENTS_PER_HALF_BY_TIER[providerBusynessTier(providerName)] ?? PATIENTS_PER_HALF_BY_TIER[DEFAULT_BUSYNESS_TIER];
}

// Each person's office with the shorter commute — the weekly planner
// (lib/suggestedWeek.ts) keeps people here when it can. Only the people
// listed are moved by the planner; everyone else is left where the normal
// schedule puts them. Matched against Staff.name.
export const PREFERRED_OFFICE: Record<string, Office> = {
  Anna: "BETHESDA",
  Ben: "BETHESDA",
  Emma: "BETHESDA",
  Reda: "BETHESDA",
  Mark: "BETHESDA",
  Isabel: "BETHESDA",
  Hope: "GERMANTOWN",
  Jen: "GERMANTOWN",
  Charlie: "GERMANTOWN",
  Shelby: "GERMANTOWN",
  Jenish: "GERMANTOWN",
};

// Each office's staples: people that office needs on site, not just people
// who'd rather work there. The weekly planner moves free scribes around
// first and only takes a staple off their office as a last resort (an
// office badly short with nobody else who could go). Cindy and Shelby are
// x-ray techs, whom the planner never moves anyway.
export const OFFICE_STAPLES: Record<string, Office> = {
  Mark: "BETHESDA",
  Isabel: "BETHESDA",
  Cindy: "BETHESDA",
  Charlie: "GERMANTOWN",
  Jenish: "GERMANTOWN",
  Shelby: "GERMANTOWN",
};

export const WEEKDAY_LABELS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"];

export const OFFICE_LABELS: Record<Office, string> = {
  BETHESDA: "Bethesda",
  GERMANTOWN: "Germantown",
};

export const HALF_LABELS: Record<Half, string> = {
  AM: "Morning",
  PM: "Afternoon",
};
