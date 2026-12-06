import { prisma } from "./prisma";
import { findStaffPosition, getDaySchedule, type DaySchedule, type PositionRef } from "./schedule";
import { easternToday, weekDates, weekdayIndex } from "./date";
import { isFederalHoliday } from "./holidays";
import { getWorkingHolidays } from "./workingHolidays";
import {
  OFFICE_STAPLES,
  HALF_LABELS,
  HALVES,
  OFFICES,
  OFFICE_LABELS,
  PREFERRED_OFFICE,
  SCRIBE_PRIORITY,
  expectedPatientsPerHalf,
  providerBusynessTier,
  type Half,
  type Office,
  type Role,
} from "./types";

// The weekly planner: a suggested placement for the people in
// PREFERRED_OFFICE across a whole Mon-Fri week, built from that week's
// provider templates, provider absences and staff absences as they stand
// right now. Nothing here writes anything until a manager applies it (see
// applyWeekPlan), and then only as ordinary Assignment rows, so every
// suggestion can still be undone one placement at a time from Home.
//
// What it fixes in place (never moves):
//  - anyone scribing a doctor who's in, including a scribe following their
//    doctor from one office to the other mid-day (Reda on Monday)
//  - x-ray techs, who only ever do x-ray
//  - anyone a manager (or the person themself) already explicitly placed
//  - anyone the normal schedule leaves unplaced that half (their office is
//    closed, a gap in their own template, or they took themselves off) —
//    the planner moves people around, it doesn't call anyone in
// What it moves: everyone else on the list who's placed in rooming — in
// practice, scribes whose doctor is out, off or in surgery. The office
// staples (OFFICE_STAPLES: Mark and Isabel in Bethesda, Charlie and Jenish
// in Germantown) are movable on paper but only as a last resort, when an
// office is badly short and no free scribe could go instead.
//
// What it weighs:
//  - Workload balance. Rooming staff (scribes excluded — they're tied to
//    their own doctor) are split between the open offices in proportion
//    to each office's expected patients (expectedPatientsPerHalf), every
//    half, with a running weekly total so rounding doesn't keep shorting
//    the same office all week. An open office is never left with nobody
//    rooming when someone could go.
//  - Commute. A day that takes someone to the office that isn't their
//    preferred one costs, and more each time it's the same person again
//    that week, so those days get shared around. It's per day, not per
//    half: home -> near office -> far office -> home is as much driving as
//    a whole day at the far office.
//  - Mid-day drives between offices, except for a scribe scribing both
//    halves (they go where their doctors go).
// How these trade off is set by the weights below.
// A doctor ("Dr. ...") who's in with no scribe gets one first, picked from
// whoever's free and can scribe: someone already with that doctor or at
// that office the other half, then someone who prefers that office, then
// SCRIBE_PRIORITY.
//
// Each day is solved exactly: every movable person's (morning, afternoon)
// office pair is tried, with a small dynamic program over how many movable
// people each office gets, so a week of ~11 people takes milliseconds.

// Priorities, in order (as set by the managers):
//  1. Balance: each office's rooming in line with its providers and workload.
//  2. Staples (OFFICE_STAPLES) stay at their office unless absolutely necessary.
//  3. As few mid-day drives as possible (scribes following doctors exempt).
//  4. People at their closer office when the schedule allows; and when
//     someone does drive mid-day, the afternoon at the closer office.
// Balance is squared, so moving one person to an office that's `d` people
// under its share gains 2 * W_BALANCE * (2d - 1) for that half: nothing at
// half a person short (no shuffling over rounding), 40 at a full person.
// A free scribe's mid-day drive plus far-office day (~17) is worth it from
// about 0.7 of a person short. A staple only moves (100+) when an office is
// nearly two people short and no free scribe can go.
const W_BALANCE = 20; // per (staff over/under the office's fair share)², per office, per half
const W_WEEK_BALANCE = 1; // the same, on the week's running total so far
// Two rooming staff per provider seeing patients is plenty ("4 staff for 2
// doctors"): rooming past that does nothing for balance (it's counted as
// the cap) and costs W_OVER_CAP each; under it costs W_UNDER_CAP each.
const ROOMING_PER_PROVIDER = 2;
const W_OVER_CAP = 10; // per rooming person past the office's cap
const W_UNDER_CAP = 10; // per rooming person short of the office's cap
// Someone whose morning office is closed in the afternoon can just leave at
// lunch rather than drive to the other office — worth it unless that office
// actually needs them.
const W_LEAVE_AT_LUNCH = 6;
const W_SWITCH = 12; // a mid-day drive between offices
const W_FAR_DAY = 8; // a day that takes someone to the office that isn't their preferred one
const FAR_DAY_FAIRNESS = 0.5; // each earlier far day that week makes the next one cost 50% more
const W_FAR_AFTERNOON = 2; // on a drive day, ending the day at the far office instead of starting there
const W_MOVE = 0.5; // a half moved from where the normal schedule already has them (tie-breaker)
const W_STAPLE_AWAY = 100; // a half an office staple spends away from their office

export type Placement = { office: Office; role: Role; providerId: string | null; providerName: string | null };

export type PlanCell = {
  staffId: string;
  name: string;
  preferred: Office | null;
  current: Placement | null;
  suggested: Placement | null;
  // Fixed by something the planner doesn't move (see the top of this file),
  // or out, or a past day.
  locked: boolean;
  changed: boolean;
};

export type OfficeView = {
  open: boolean;
  patients: number;
  providers: { id: string; name: string; scribe: string | null; scribeIsNew: boolean }[];
  rooming: { name: string; from: string | null }[];
  xray: string[];
  roomingBefore: number;
};

export type PlanHalf = { cells: PlanCell[]; offices: Record<Office, OfficeView> };

export type PlanDay = { date: string; skipped: string | null; halves: Record<Half, PlanHalf> | null };

export type PlanChange = {
  key: string;
  date: string;
  half: Half;
  staffId: string;
  name: string;
  from: Placement | null;
  // null = leaves at lunch (their morning office is closed that afternoon).
  to: Placement | null;
  // Why, in a few words, e.g. "Closer to home" or the imbalance it fixes.
  reason: string;
};

export type PlanMetrics = {
  // Person-days that take someone to the office that isn't their preferred one.
  farDays: number;
  // Person-days with a mid-day drive between offices (not counting someone
  // scribing both halves).
  switches: number;
  // Halves where one office has at least one more rooming person than its
  // patient load calls for.
  unevenHalves: number;
};

// One-off changes to a doctor's normal weekly schedule that week (an
// absence, running late, or a surgery half turned into clinic), so whoever
// reviews the plan can see what it's reacting to.
export type ProviderChange = { date: string; provider: string; text: string };

export type WeekPlan = {
  monday: string;
  providerChanges: ProviderChange[];
  days: PlanDay[];
  changes: PlanChange[];
  before: PlanMetrics;
  after: PlanMetrics;
};

export const planChangeKey = (date: string, half: Half, staffId: string) => `${date}|${half}|${staffId}`;

type Person = { id: string; name: string; kind: string; canScribe: boolean; preferred: Office; staple: Office | null };

type Slot = {
  current: Placement | null;
  // undefined = the planner decides; otherwise where they're fixed (null =
  // not placed anywhere this half).
  fixed: Placement | null | undefined;
};

function scribeRank(name: string) {
  const i = SCRIBE_PRIORITY.indexOf(name);
  return i === -1 ? SCRIBE_PRIORITY.length : i;
}

function samePlacement(a: Placement | null, b: Placement | null) {
  if (!a || !b) return a === b;
  return a.office === b.office && a.role === b.role && (a.providerId ?? null) === (b.providerId ?? null);
}

function toPlacement(pos: PositionRef | null, providerNames: Map<string, string>): Placement | null {
  if (!pos) return null;
  return { office: pos.office, role: pos.role, providerId: pos.providerId, providerName: pos.providerId ? (providerNames.get(pos.providerId) ?? null) : null };
}

const isOpen = (day: DaySchedule, half: Half, office: Office) => day.halves[half][office].providers.length > 0;

const officePatients = (day: DaySchedule, half: Half, office: Office) =>
  day.halves[half][office].providers.reduce((sum, p) => sum + expectedPatientsPerHalf(p.provider.name, day.weekday), 0);

// Each office's share of the half's work: half by how many providers are
// seeing patients there, half by how many patients they're expected to see.
// A telehealth-only provider (0 expected patients) counts for neither.
function officeLoad(day: DaySchedule, half: Half): Record<Office, number> {
  const providers = {} as Record<Office, number>;
  const patients = {} as Record<Office, number>;
  for (const o of OFFICES) {
    const seeing = day.halves[half][o].providers.map((p) => expectedPatientsPerHalf(p.provider.name, day.weekday)).filter((n) => n > 0);
    providers[o] = seeing.length;
    patients[o] = seeing.reduce((a, b) => a + b, 0);
  }
  const totalProviders = providers.BETHESDA + providers.GERMANTOWN;
  const totalPatients = patients.BETHESDA + patients.GERMANTOWN;
  const load = {} as Record<Office, number>;
  for (const o of OFFICES) {
    load[o] =
      totalProviders === 0 ? 1 / OFFICES.length : 0.5 * (providers[o] / totalProviders) + 0.5 * (totalPatients > 0 ? patients[o] / totalPatients : providers[o] / totalProviders);
  }
  return load;
}

// Most rooming staff an office can use this half (see ROOMING_PER_PROVIDER).
function officeCap(day: DaySchedule, half: Half): Record<Office, number> {
  const cap = {} as Record<Office, number>;
  for (const o of OFFICES) {
    cap[o] = ROOMING_PER_PROVIDER * day.halves[half][o].providers.filter((p) => expectedPatientsPerHalf(p.provider.name, day.weekday) > 0).length;
  }
  return cap;
}

// How far each open office's useful rooming (capped — see officeCap) is
// from its share of the half's useful rooming, in people. Empty when fewer
// than two offices are open — with one office there's nothing to balance.
function roomingDeviation(roomers: Record<Office, number>, load: Record<Office, number>, open: Record<Office, boolean>, cap: Record<Office, number>) {
  if (!OFFICES.every((o) => open[o])) return null;
  const useful = {} as Record<Office, number>;
  for (const o of OFFICES) useful[o] = Math.min(roomers[o], cap[o]);
  const total = useful.BETHESDA + useful.GERMANTOWN;
  const dev = {} as Record<Office, number>;
  for (const o of OFFICES) dev[o] = useful[o] - total * load[o];
  return dev;
}

function balanceCost(
  roomers: Record<Office, number>,
  load: Record<Office, number>,
  open: Record<Office, boolean>,
  cap: Record<Office, number>,
  weekDev: Record<Office, number>
) {
  let cost = 0;
  for (const o of OFFICES) {
    if (!open[o]) continue;
    cost += W_OVER_CAP * Math.max(0, roomers[o] - cap[o]) + W_UNDER_CAP * Math.max(0, cap[o] - roomers[o]);
  }
  const dev = roomingDeviation(roomers, load, open, cap);
  if (!dev) return cost;
  for (const o of OFFICES) {
    cost += W_BALANCE * dev[o] ** 2;
    cost += W_WEEK_BALANCE * ((weekDev[o] + dev[o]) ** 2 - weekDev[o] ** 2);
  }
  return cost;
}

const isFarDay = (preferred: Office, am: Placement | null, pm: Placement | null) =>
  (am !== null && am.office !== preferred) || (pm !== null && pm.office !== preferred);

const isSwitch = (am: Placement | null, pm: Placement | null) =>
  am !== null && pm !== null && am.office !== pm.office && !(am.role === "SCRIBE" && pm.role === "SCRIBE");

function countMetrics(cells: Record<Half, PlanCell[]>, pick: (c: PlanCell) => Placement | null) {
  let farDays = 0;
  let switches = 0;
  cells.AM.forEach((amCell, i) => {
    const am = pick(amCell);
    const pm = pick(cells.PM[i]);
    if (amCell.preferred && isFarDay(amCell.preferred, am, pm)) farDays++;
    if (isSwitch(am, pm)) switches++;
  });
  return { farDays, switches };
}

type DayResult = { day: PlanDay; devAfter: Record<Half, Record<Office, number> | null> };

function planDay(
  date: string,
  day: DaySchedule,
  roster: Person[],
  weekDev: Record<Office, number>,
  priorFarDays: Map<string, number>,
  isPast: boolean
): DayResult {
  const providerNames = new Map<string, string>();
  for (const half of HALVES) for (const o of OFFICES) for (const p of day.halves[half][o].providers) providerNames.set(p.provider.id, p.provider.name);
  const rosterIds = new Set(roster.map((p) => p.id));

  // 1. Where everyone is now, and who's fixed.
  const slots = new Map<string, Record<Half, Slot>>();
  for (const person of roster) {
    const bySlot = {} as Record<Half, Slot>;
    for (const half of HALVES) {
      const pos = findStaffPosition(day, half, person.id);
      const current = toPlacement(pos, providerNames);
      const movable = !isPast && person.kind !== "XRAY" && pos?.role === "ROOMING" && !pos.assignmentId;
      bySlot[half] = { current, fixed: movable ? undefined : current };
    }
    slots.set(person.id, bySlot);
  }

  // 2. A doctor who's in with nobody scribing gets someone free who can.
  const scribeFills = new Set<string>(); // `${half}|${staffId}`
  if (!isPast) {
    for (const half of HALVES) {
      const other: Half = half === "AM" ? "PM" : "AM";
      const needs = OFFICES.flatMap((office) =>
        day.halves[half][office].providers
          .filter((p) => !p.scribe && p.provider.name.startsWith("Dr."))
          .map((p) => ({ office, providerId: p.provider.id, providerName: p.provider.name, tier: providerBusynessTier(p.provider.name) }))
      ).sort((a, b) => a.tier - b.tier);
      for (const need of needs) {
        const candidates = roster
          .filter((p) => p.canScribe && slots.get(p.id)![half].fixed === undefined)
          .map((p) => {
            const otherFixed = slots.get(p.id)![other].fixed;
            return {
              person: p,
              key: [
                otherFixed?.role === "SCRIBE" && otherFixed.providerId === need.providerId ? 0 : 1,
                otherFixed && otherFixed.office !== need.office ? 1 : 0,
                p.preferred !== need.office ? 1 : 0,
                scribeRank(p.name),
              ],
            };
          })
          .sort((a, b) => {
            for (let i = 0; i < a.key.length; i++) if (a.key[i] !== b.key[i]) return a.key[i] - b.key[i];
            return a.person.name.localeCompare(b.person.name);
          });
        const pick = candidates[0]?.person;
        if (!pick) continue;
        slots.get(pick.id)![half].fixed = { office: need.office, role: "SCRIBE", providerId: need.providerId, providerName: need.providerName };
        scribeFills.add(`${half}|${pick.id}`);
      }
    }
  }

  // 3. Per half: what's already settled — rooming staff the planner isn't
  // moving (anyone not on the list, plus anyone on it who's fixed in
  // rooming) — and each office's expected patients.
  const open = {} as Record<Half, Record<Office, boolean>>;
  const patients = {} as Record<Half, Record<Office, number>>;
  const load = { AM: officeLoad(day, "AM"), PM: officeLoad(day, "PM") };
  const cap = { AM: officeCap(day, "AM"), PM: officeCap(day, "PM") };
  const fixedRooming = {} as Record<Half, Record<Office, number>>;
  const flexCount = { AM: 0, PM: 0 } as Record<Half, number>;
  for (const half of HALVES) {
    open[half] = {} as Record<Office, boolean>;
    patients[half] = {} as Record<Office, number>;
    fixedRooming[half] = {} as Record<Office, number>;
    for (const o of OFFICES) {
      open[half][o] = isOpen(day, half, o);
      patients[half][o] = officePatients(day, half, o);
      fixedRooming[half][o] =
        day.halves[half][o].rooming.filter((r) => !rosterIds.has(r.staffId)).length +
        roster.filter((p) => {
          const f = slots.get(p.id)![half].fixed;
          return f?.role === "ROOMING" && f.office === o;
        }).length;
    }
  }

  // 4. Every movable person's possible (morning, afternoon) offices, each
  // with the cost that's theirs alone (commute, mid-day drive, moving).
  type Option = { office: Record<Half, Office | null>; role: Record<Half, Role | null>; flex: Record<Half, boolean>; cost: number };
  const movable = roster.filter((p) => HALVES.some((h) => slots.get(p.id)![h].fixed === undefined));
  for (const p of movable) for (const h of HALVES) if (slots.get(p.id)![h].fixed === undefined) flexCount[h]++;

  const optionsFor = (p: Person): Option[] => {
    const s = slots.get(p.id)!;
    const choices = (h: Half): { office: Office | null; role: Role | null; flex: boolean }[] =>
      s[h].fixed === undefined
        ? OFFICES.filter((o) => open[h][o]).map((o) => ({ office: o, role: "ROOMING" as Role, flex: true }))
        : [{ office: s[h].fixed?.office ?? null, role: s[h].fixed?.role ?? null, flex: false }];
    const asPlacement = (c: { office: Office | null; role: Role | null }): Placement | null =>
      c.office && c.role ? { office: c.office, role: c.role, providerId: null, providerName: null } : null;
    const out: Option[] = [];
    for (const am of choices("AM")) {
      // Leaving at lunch: only from a movable afternoon, when the morning's
      // office closes for the afternoon.
      const pmChoices = choices("PM");
      if (s.PM.fixed === undefined && am.office && !open.PM[am.office]) pmChoices.push({ office: null, role: null, flex: true });
      for (const pm of pmChoices) {
        let cost = 0;
        if (pm.flex && pm.office === null) cost += W_LEAVE_AT_LUNCH;
        if (isFarDay(p.preferred, asPlacement(am), asPlacement(pm))) cost += W_FAR_DAY * (1 + FAR_DAY_FAIRNESS * (priorFarDays.get(p.id) ?? 0));
        if (isSwitch(asPlacement(am), asPlacement(pm))) {
          cost += W_SWITCH;
          if (pm.office !== p.preferred) cost += W_FAR_AFTERNOON;
        }
        for (const [h, c] of [["AM", am], ["PM", pm]] as const) {
          const cur = s[h].current;
          if (c.flex && (!cur || cur.office !== c.office || cur.role !== "ROOMING")) cost += W_MOVE;
          if (c.flex && c.office && p.staple && c.office !== p.staple) cost += W_STAPLE_AWAY;
        }
        out.push({ office: { AM: am.office, PM: pm.office }, role: { AM: am.role, PM: pm.role }, flex: { AM: am.flex, PM: pm.flex }, cost });
      }
    }
    return out;
  };

  // 5. Dynamic program over (movable people rooming in Bethesda AM, in
  // Bethesda PM) — balance only depends on those counts, everything else
  // is per person, so this finds the true best combination.
  type Entry = { cost: number; back: { prevKey: string; opt: number } | null };
  const personOptions = movable.map(optionsFor);
  const layers: Map<string, Entry>[] = [new Map([["0,0,0", { cost: 0, back: null }]])];
  personOptions.forEach((opts) => {
    const next = new Map<string, Entry>();
    for (const [key, entry] of layers[layers.length - 1]) {
      const [bA, bP, offP] = key.split(",").map(Number);
      opts.forEach((opt, i) => {
        const nA = bA + (opt.flex.AM && opt.office.AM === "BETHESDA" ? 1 : 0);
        const nP = bP + (opt.flex.PM && opt.office.PM === "BETHESDA" ? 1 : 0);
        const nOff = offP + (opt.flex.PM && opt.office.PM === null ? 1 : 0);
        const nk = `${nA},${nP},${nOff}`;
        const cost = entry.cost + opt.cost;
        const existing = next.get(nk);
        if (!existing || cost < existing.cost - 1e-9) next.set(nk, { cost, back: { prevKey: key, opt: i } });
      });
    }
    layers.push(next);
  });

  // Movable people this half not in Bethesda and not leaving at lunch are
  // in Germantown (options never pick a closed office).
  const roomersFor = (half: Half, bethesdaFlex: number, leaving: number): Record<Office, number> => ({
    BETHESDA: fixedRooming[half].BETHESDA + bethesdaFlex,
    GERMANTOWN: fixedRooming[half].GERMANTOWN + (flexCount[half] - bethesdaFlex - leaving),
  });

  let bestKey = "0,0,0";
  let bestCost = Infinity;
  for (const [key, entry] of layers[layers.length - 1]) {
    const [bA, bP, offP] = key.split(",").map(Number);
    const cost =
      entry.cost +
      balanceCost(roomersFor("AM", bA, 0), load.AM, open.AM, cap.AM, weekDev) +
      balanceCost(roomersFor("PM", bP, offP), load.PM, open.PM, cap.PM, weekDev);
    if (cost < bestCost - 1e-9) {
      bestCost = cost;
      bestKey = key;
    }
  }

  const chosen = new Map<string, Option>();
  let key = bestKey;
  for (let i = movable.length; i > 0; i--) {
    const entry = layers[i].get(key)!;
    chosen.set(movable[i - 1].id, personOptions[i - 1][entry.back!.opt]);
    key = entry.back!.prevKey;
  }

  // 6. Results, per half.
  const halves = {} as Record<Half, PlanHalf>;
  const devAfter = {} as Record<Half, Record<Office, number> | null>;
  for (const half of HALVES) {
    const cells: PlanCell[] = roster.map((p) => {
      const s = slots.get(p.id)![half];
      let suggested: Placement | null;
      if (s.fixed !== undefined) suggested = s.fixed;
      else {
        const office = chosen.get(p.id)!.office[half];
        suggested = office ? { office, role: "ROOMING", providerId: null, providerName: null } : null;
      }
      const locked = s.fixed !== undefined && !scribeFills.has(`${half}|${p.id}`);
      return { staffId: p.id, name: p.name, preferred: p.preferred, current: s.current, suggested, locked, changed: !samePlacement(s.current, suggested) };
    });

    const offices = {} as Record<Office, OfficeView>;
    const roomersAfter = {} as Record<Office, number>;
    for (const o of OFFICES) {
      const slot = day.halves[half][o];
      const providers = slot.providers.map((pc) => {
        const filled = cells.find((c) => c.suggested?.role === "SCRIBE" && c.suggested.providerId === pc.provider.id);
        return {
          id: pc.provider.id,
          name: pc.provider.name,
          scribe: pc.scribe?.name ?? filled?.name ?? null,
          scribeIsNew: !pc.scribe && Boolean(filled),
        };
      });
      const rooming = [
        ...slot.rooming.filter((r) => !rosterIds.has(r.staffId)).map((r) => ({ name: r.name, from: null })),
        ...cells
          .filter((c) => c.suggested?.role === "ROOMING" && c.suggested.office === o)
          .map((c) => ({
            name: c.name,
            from: !c.changed ? null : c.current ? (c.current.office === o ? "a different role" : OFFICE_LABELS[c.current.office]) : "not placed",
          })),
      ].sort((a, b) => a.name.localeCompare(b.name));
      roomersAfter[o] = rooming.length;
      offices[o] = {
        open: open[half][o],
        patients: patients[half][o],
        providers,
        rooming,
        xray: slot.xray.map((x) => x.name),
        roomingBefore: slot.rooming.length,
      };
    }
    devAfter[half] = roomingDeviation(roomersAfter, load[half], open[half], cap[half]);
    halves[half] = { cells, offices };
  }

  return { day: { date, skipped: null, halves }, devAfter };
}

// The main reason behind one suggested move, for the manager reading it:
// a doctor's empty scribe spot, keeping someone at their own office all
// day, saving a mid-day drive, or otherwise the imbalance (in the schedule
// as it stands) that it evens out. "Closer to home" only when it actually
// takes the far office out of their day — half a day back home with the
// other half still far away saves no driving, so that's a workload move.
function changeReason(cell: PlanCell, otherCell: PlanCell, otherHalfName: Half, offices: Record<Office, OfficeView>): string {
  const to = cell.suggested;
  if (!to) return "Their morning office is closed this afternoon and the other office doesn't need them";
  if (to.role === "SCRIBE") return `${to.providerName ?? "The doctor"} has no scribe otherwise`;
  const otherHalf = otherCell.suggested;
  // Only a drive saved against where they already are the other half — if
  // that half is moving too, the pair of moves is about something else.
  const savesDrive =
    otherHalf !== null && otherHalf.office === to.office && otherCell.current?.office === to.office && cell.current?.office !== to.office;
  const allDayHome = to.office === cell.preferred && (otherHalf === null || otherHalf.office === cell.preferred);
  if (allDayHome) return savesDrive ? "At their own office all day, no mid-day drive" : "At their own office all day";
  if (savesDrive) return `Same office as their ${HALF_LABELS[otherHalfName].toLowerCase()}, so no mid-day drive`;
  // What each office would have under the rest of the plan if this one
  // person stayed put — other moves the same half (a roomer pulled in to
  // scribe, say) are often what makes this one necessary.
  const from = cell.current?.office;
  const describeOffice = (o: Office, delta: number) => {
    const docs = offices[o].providers.length;
    return `${OFFICE_LABELS[o]} ${docs} doctor${docs === 1 ? "" : "s"} with ${offices[o].rooming.length + delta} rooming`;
  };
  const fromPart = from && from !== to.office && offices[from].open ? `, ${describeOffice(from, 1)}` : "";
  return `Evens out the workload — otherwise ${describeOffice(to.office, -1)}${fromPart}`;
}

function describeProviderChanges(
  dates: string[],
  absences: { date: string; half: string; surgery: boolean; lateMinutes: number | null; provider: { id: string; name: string; active: boolean } }[],
  autoOverrides: { date: string; half: string; provider: { id: string; name: string; active: boolean } }[],
  slots: { providerId: string; weekday: number; half: string; surgery: boolean }[]
): ProviderChange[] {
  const halfWord = (h: string) => (h === "AM" ? "morning" : "afternoon");
  // Only absences from a half they'd actually be working — a day off they
  // never had scheduled isn't news.
  const scheduled = (providerId: string, date: string, half: string) => {
    const weekday = weekdayIndex(date);
    return slots.some((s) => s.providerId === providerId && s.weekday === weekday && (half === "ALL" || half === "CUSTOM" || s.half === half));
  };
  const out: (ProviderChange & { order: number })[] = [];
  for (const a of absences) {
    if (!a.provider.active || !scheduled(a.provider.id, a.date, a.half)) continue;
    const what = a.surgery ? "in surgery" : "out";
    const text =
      a.half === "CUSTOM"
        ? `running late${a.lateMinutes ? ` (~${a.lateMinutes} min)` : ""}`
        : a.half === "ALL"
          ? `${what} all day`
          : `${what} in the ${halfWord(a.half)}`;
    out.push({ date: a.date, provider: a.provider.name, text, order: a.half === "PM" ? 1 : 0 });
  }
  for (const o of autoOverrides) {
    if (!o.provider.active) continue;
    out.push({ date: o.date, provider: o.provider.name, text: `seeing patients in the ${halfWord(o.half)} instead of surgery`, order: o.half === "PM" ? 1 : 0 });
  }
  // "Out in the morning" + "out in the afternoon" the same day reads better
  // as one "out all day".
  for (const c of [...out]) {
    if (!c.text.endsWith(" in the morning")) continue;
    const verb = c.text.slice(0, -" in the morning".length);
    const pm = out.find((d) => d.date === c.date && d.provider === c.provider && d.text === `${verb} in the afternoon`);
    if (!pm) continue;
    out.splice(out.indexOf(pm), 1);
    c.text = `${verb} all day`;
  }
  return out
    .filter((c) => dates.includes(c.date))
    .sort((a, b) => a.date.localeCompare(b.date) || a.order - b.order || a.provider.localeCompare(b.provider))
    .map(({ order: _order, ...c }) => c);
}

// The week's one-off doctor changes, plus a fingerprint of every doctor's
// weekly template (an edit there changes the plan too, though it isn't a
// one-off). Cheap enough for Home to check on every visit (see
// components/ProposedWeekButton.tsx), which reopens the proposed schedule
// for a manager when anything here is new to them.
export async function getProviderChanges(monday: string): Promise<{ changes: ProviderChange[]; templateKey: string }> {
  const dates = weekDates(monday);
  const [absences, autoOverrides, slots] = await Promise.all([
    prisma.providerAbsence.findMany({ where: { date: { in: dates } }, include: { provider: true } }),
    prisma.providerAutoOverride.findMany({ where: { date: { in: dates } }, include: { provider: true } }),
    prisma.providerScheduleSlot.findMany({ where: { office: { not: null } } }),
  ]);
  const template = slots
    .map((s) => `${s.providerId}:${s.weekday}:${s.half}:${s.office}:${s.surgery ? 1 : 0}`)
    .sort()
    .join("|");
  let hash = 0;
  for (let i = 0; i < template.length; i++) hash = (Math.imul(hash, 31) + template.charCodeAt(i)) | 0;
  return { changes: describeProviderChanges(dates, absences, autoOverrides, slots), templateKey: `template:${(hash >>> 0).toString(36)}` };
}

export const providerChangeKey = (c: ProviderChange) => `${c.date}|${c.provider}|${c.text}`;

export async function buildWeekPlan(monday: string): Promise<WeekPlan> {
  const dates = weekDates(monday);
  const today = easternToday();
  const [staff, workingHolidays, schedules, { changes: providerChanges }] = await Promise.all([
    prisma.staff.findMany({ where: { active: true } }),
    getWorkingHolidays(dates),
    Promise.all(dates.map((d) => getDaySchedule(d))),
    getProviderChanges(monday),
  ]);
  const roster: Person[] = staff
    .filter((s) => PREFERRED_OFFICE[s.name])
    .map((s) => ({
      id: s.id,
      name: s.name,
      kind: s.kind,
      canScribe: s.canScribe,
      preferred: PREFERRED_OFFICE[s.name],
      staple: OFFICE_STAPLES[s.name] ?? null,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));

  const weekDev: Record<Office, number> = { BETHESDA: 0, GERMANTOWN: 0 };
  const priorFarDays = new Map<string, number>();
  const days: PlanDay[] = [];
  const changes: PlanChange[] = [];
  const before: PlanMetrics = { farDays: 0, switches: 0, unevenHalves: 0 };
  const after: PlanMetrics = { farDays: 0, switches: 0, unevenHalves: 0 };

  dates.forEach((date, i) => {
    if (isFederalHoliday(date) && !workingHolidays.has(date)) {
      days.push({ date, skipped: "Holiday — office closed", halves: null });
      return;
    }
    const day = schedules[i];
    const isPast = date < today;
    const result = planDay(date, day, roster, weekDev, priorFarDays, isPast);
    days.push(isPast ? { ...result.day, skipped: "Already past" } : result.day);
    if (isPast || !result.day.halves) return;

    const halves = result.day.halves;
    for (const half of HALVES) {
      const other: Half = half === "AM" ? "PM" : "AM";
      halves[half].cells.forEach((c, j) => {
        if (!c.changed) return;
        changes.push({
          key: planChangeKey(date, half, c.staffId),
          date,
          half,
          staffId: c.staffId,
          name: c.name,
          from: c.current,
          to: c.suggested,
          reason: changeReason(c, halves[other].cells[j], other, halves[half].offices),
        });
      });
      // Balance before: the schedule as it stands, everyone in rooming counted.
      const roomersBefore = {} as Record<Office, number>;
      const open = {} as Record<Office, boolean>;
      for (const o of OFFICES) {
        roomersBefore[o] = day.halves[half][o].rooming.length;
        open[o] = isOpen(day, half, o);
      }
      const devBefore = roomingDeviation(roomersBefore, officeLoad(day, half), open, officeCap(day, half));
      if (devBefore && Math.abs(devBefore.BETHESDA) >= 1) before.unevenHalves++;
      const devAfter = result.devAfter[half];
      if (devAfter && Math.abs(devAfter.BETHESDA) >= 1) after.unevenHalves++;
      if (devAfter) for (const o of OFFICES) weekDev[o] += devAfter[o];
    }

    const cells = { AM: halves.AM.cells, PM: halves.PM.cells };
    const b = countMetrics(cells, (c) => c.current);
    const a = countMetrics(cells, (c) => c.suggested);
    before.farDays += b.farDays;
    before.switches += b.switches;
    after.farDays += a.farDays;
    after.switches += a.switches;
    cells.AM.forEach((c, j) => {
      if (c.preferred && isFarDay(c.preferred, c.suggested, cells.PM[j].suggested)) priorFarDays.set(c.staffId, (priorFarDays.get(c.staffId) ?? 0) + 1);
    });
  });

  return { monday, providerChanges, days, changes, before, after };
}

// null = take them off that half: the same AutoOverride as someone removing
// themselves from a computed spot on Home, so it's undone the same way.
async function writePlacement(date: string, half: Half, staffId: string, to: Placement | null) {
  if (!to) {
    await prisma.autoOverride.upsert({ where: { staffId_date_half: { staffId, date, half } }, create: { staffId, date, half }, update: {} });
    return true;
  }
  if (to.role === "SCRIBE") {
    const taken = await prisma.assignment.findFirst({ where: { date, half, role: "SCRIBE", providerId: to.providerId, NOT: { staffId } } });
    if (taken) return false;
  }
  await prisma.assignment.upsert({
    where: { staffId_date_half: { staffId, date, half } },
    create: { date, half, office: to.office, role: to.role, staffId, providerId: to.providerId },
    update: { office: to.office, role: to.role, providerId: to.providerId },
  });
  return true;
}

// Writes the chosen suggestions (`keys`, or every change if null) as
// Assignment rows. The plan is rebuilt here from live data rather than
// trusted from the browser, so a key that no longer matches a suggestion
// (someone called out since the page loaded, say) is just skipped. On any
// day something's applied, the plan's unchanged spots are re-checked
// afterwards too and pinned if they drifted — the computed defaults
// (autopopulate especially) react to who's where, so moving one person can
// otherwise nudge another off the plan.
export async function applyWeekPlan(monday: string, keys: string[] | null) {
  const plan = await buildWeekPlan(monday);
  const selected = new Set(keys ?? plan.changes.map((c) => c.key));
  let applied = 0;
  let pinned = 0;
  let skipped = 0;

  for (const day of plan.days) {
    if (day.skipped || !day.halves) continue;
    const halves = day.halves;
    const targets = HALVES.flatMap((half) =>
      halves[half].cells
        .filter((c) => !c.locked && (c.suggested || c.changed) && (!c.changed || selected.has(planChangeKey(day.date, half, c.staffId))))
        .map((c) => ({ half, staffId: c.staffId, to: c.suggested, changed: c.changed }))
    );
    if (!targets.some((t) => t.changed)) continue;

    for (let round = 0; round < 3; round++) {
      const live = await getDaySchedule(day.date);
      const providerNames = new Map<string, string>();
      for (const half of HALVES) for (const o of OFFICES) for (const p of live.halves[half][o].providers) providerNames.set(p.provider.id, p.provider.name);
      const off = targets.filter((t) => !samePlacement(toPlacement(findStaffPosition(live, t.half, t.staffId), providerNames), t.to));
      if (off.length === 0) break;
      for (const t of off) {
        if ((t.to && !isOpen(live, t.half, t.to.office)) || !(await writePlacement(day.date, t.half, t.staffId, t.to))) {
          if (round === 0) skipped++;
          continue;
        }
        if (round === 0 && t.changed) applied++;
        else pinned++;
      }
    }
  }

  return { applied, pinned, skipped };
}
