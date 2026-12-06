import { prisma } from "./prisma";
import { findStaffPosition, getDaySchedule, type DaySchedule, type PositionRef } from "./schedule";
import { easternToday, weekDates } from "./date";
import { isFederalHoliday } from "./holidays";
import { getWorkingHolidays } from "./workingHolidays";
import {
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
// What it moves: everyone else on the list who's placed in rooming —
// default rooming staff, and scribes whose doctor is out, off or in surgery.
//
// Goals, most important first:
//  1. Workload balance. Rooming staff (scribes excluded — they're tied to
//     their own doctor) are split between the open offices in proportion
//     to each office's expected patients (expectedPatientsPerHalf), every
//     half, with a running weekly total so rounding doesn't keep shorting
//     the same office all week. An open office is never left with nobody
//     rooming when someone could go.
//  2. Commute. A day that takes someone to the office that isn't their
//     preferred one costs, and a bit more each time it's the same person
//     again that week, so those days get shared around. It's per day, not
//     per half: home -> near office -> far office -> home is as much
//     driving as a whole day at the far office.
//  3. Mid-day drives between offices, except for a scribe scribing both
//     halves (they go where their doctors go). Given the above, moving
//     someone for the whole day beats moving them for half of it.
// A doctor ("Dr. ...") who's in with no scribe gets one first, picked from
// whoever's free and can scribe: someone already with that doctor or at
// that office the other half, then someone who prefers that office, then
// SCRIBE_PRIORITY.
//
// Each day is solved exactly: every movable person's (morning, afternoon)
// office pair is tried, with a small dynamic program over how many movable
// people each office gets, so a week of ~11 people takes milliseconds.

// Balance is squared, so moving one person to an office that's `d` people
// under its share gains 2 * W_BALANCE * (2d - 1): nothing at half a person
// short, 12 at a full person. A far-office day plus a mid-day drive (8.5
// with the tie-breaker) is only worth it at about 0.85 of a person short; a
// whole far-office day (6.5) at about 0.75.
const W_BALANCE = 6; // per (staff over/under the office's fair share)², per office, per half
const W_WEEK_BALANCE = 2; // the same, on the week's running total so far
const W_EMPTY_OFFICE = 25; // an open office with nobody rooming
const W_FAR_DAY = 6; // a day that takes someone to the office that isn't their preferred one
const FAR_DAY_FAIRNESS = 0.5; // each earlier far day that week makes the next one cost 50% more
const W_SWITCH = 2; // a mid-day drive between offices
const W_MOVE = 0.5; // a half moved from where the normal schedule already has them (tie-breaker)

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
  to: Placement;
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

export type WeekPlan = {
  monday: string;
  days: PlanDay[];
  changes: PlanChange[];
  before: PlanMetrics;
  after: PlanMetrics;
};

export const planChangeKey = (date: string, half: Half, staffId: string) => `${date}|${half}|${staffId}`;

type Person = { id: string; name: string; kind: string; canScribe: boolean; preferred: Office };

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
  day.halves[half][office].providers.reduce((sum, p) => sum + expectedPatientsPerHalf(p.provider.name), 0);

// How far each open office's rooming count is from its share of the half's
// rooming staff, in people. Empty when fewer than two offices are open —
// with one office there's nothing to balance.
function roomingDeviation(roomers: Record<Office, number>, patients: Record<Office, number>, open: Record<Office, boolean>) {
  if (!OFFICES.every((o) => open[o])) return null;
  const total = roomers.BETHESDA + roomers.GERMANTOWN;
  const load = patients.BETHESDA + patients.GERMANTOWN;
  const dev = {} as Record<Office, number>;
  for (const o of OFFICES) dev[o] = roomers[o] - (load > 0 ? (total * patients[o]) / load : total / OFFICES.length);
  return dev;
}

function balanceCost(roomers: Record<Office, number>, patients: Record<Office, number>, open: Record<Office, boolean>, weekDev: Record<Office, number>) {
  const dev = roomingDeviation(roomers, patients, open);
  if (!dev) return 0;
  const total = roomers.BETHESDA + roomers.GERMANTOWN;
  let cost = 0;
  for (const o of OFFICES) {
    cost += W_BALANCE * dev[o] ** 2;
    cost += W_WEEK_BALANCE * ((weekDev[o] + dev[o]) ** 2 - weekDev[o] ** 2);
    if (roomers[o] === 0 && total >= OFFICES.length) cost += W_EMPTY_OFFICE;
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
      for (const pm of choices("PM")) {
        let cost = 0;
        if (isFarDay(p.preferred, asPlacement(am), asPlacement(pm))) cost += W_FAR_DAY * (1 + FAR_DAY_FAIRNESS * (priorFarDays.get(p.id) ?? 0));
        if (isSwitch(asPlacement(am), asPlacement(pm))) cost += W_SWITCH;
        for (const [h, c] of [["AM", am], ["PM", pm]] as const) {
          const cur = s[h].current;
          if (c.flex && (!cur || cur.office !== c.office || cur.role !== "ROOMING")) cost += W_MOVE;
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
  const layers: Map<string, Entry>[] = [new Map([["0,0", { cost: 0, back: null }]])];
  personOptions.forEach((opts) => {
    const next = new Map<string, Entry>();
    for (const [key, entry] of layers[layers.length - 1]) {
      const [bA, bP] = key.split(",").map(Number);
      opts.forEach((opt, i) => {
        const nA = bA + (opt.flex.AM && opt.office.AM === "BETHESDA" ? 1 : 0);
        const nP = bP + (opt.flex.PM && opt.office.PM === "BETHESDA" ? 1 : 0);
        const nk = `${nA},${nP}`;
        const cost = entry.cost + opt.cost;
        const existing = next.get(nk);
        if (!existing || cost < existing.cost - 1e-9) next.set(nk, { cost, back: { prevKey: key, opt: i } });
      });
    }
    layers.push(next);
  });

  const roomersFor = (half: Half, bethesdaFlex: number): Record<Office, number> => {
    // A movable person this half is rooming at whichever office is open; if
    // only Germantown is, they're all there.
    const flexAtB = open[half].BETHESDA ? bethesdaFlex : 0;
    return { BETHESDA: fixedRooming[half].BETHESDA + flexAtB, GERMANTOWN: fixedRooming[half].GERMANTOWN + (flexCount[half] - flexAtB) };
  };

  let bestKey = "0,0";
  let bestCost = Infinity;
  for (const [key, entry] of layers[layers.length - 1]) {
    const [bA, bP] = key.split(",").map(Number);
    const cost =
      entry.cost +
      balanceCost(roomersFor("AM", bA), patients.AM, open.AM, weekDev) +
      balanceCost(roomersFor("PM", bP), patients.PM, open.PM, weekDev);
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
        const office = chosen.get(p.id)!.office[half]!;
        suggested = { office, role: "ROOMING", providerId: null, providerName: null };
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
    devAfter[half] = roomingDeviation(roomersAfter, patients[half], open[half]);
    halves[half] = { cells, offices };
  }

  return { day: { date, skipped: null, halves }, devAfter };
}

export async function buildWeekPlan(monday: string): Promise<WeekPlan> {
  const dates = weekDates(monday);
  const today = easternToday();
  const [staff, workingHolidays, schedules] = await Promise.all([
    prisma.staff.findMany({ where: { active: true } }),
    getWorkingHolidays(dates),
    Promise.all(dates.map((d) => getDaySchedule(d))),
  ]);
  const roster: Person[] = staff
    .filter((s) => PREFERRED_OFFICE[s.name])
    .map((s) => ({ id: s.id, name: s.name, kind: s.kind, canScribe: s.canScribe, preferred: PREFERRED_OFFICE[s.name] }))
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
      for (const c of halves[half].cells) {
        if (c.changed && c.suggested) {
          changes.push({ key: planChangeKey(date, half, c.staffId), date, half, staffId: c.staffId, name: c.name, from: c.current, to: c.suggested });
        }
      }
      // Balance before: the schedule as it stands, everyone in rooming counted.
      const roomersBefore = {} as Record<Office, number>;
      const patients = {} as Record<Office, number>;
      const open = {} as Record<Office, boolean>;
      for (const o of OFFICES) {
        roomersBefore[o] = day.halves[half][o].rooming.length;
        patients[o] = officePatients(day, half, o);
        open[o] = isOpen(day, half, o);
      }
      const devBefore = roomingDeviation(roomersBefore, patients, open);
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

  return { monday, days, changes, before, after };
}

async function writePlacement(date: string, half: Half, staffId: string, to: Placement) {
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
        .filter((c) => !c.locked && c.suggested && (!c.changed || selected.has(planChangeKey(day.date, half, c.staffId))))
        .map((c) => ({ half, staffId: c.staffId, to: c.suggested!, changed: c.changed }))
    );
    if (!targets.some((t) => t.changed)) continue;

    for (let round = 0; round < 3; round++) {
      const live = await getDaySchedule(day.date);
      const providerNames = new Map<string, string>();
      for (const half of HALVES) for (const o of OFFICES) for (const p of live.halves[half][o].providers) providerNames.set(p.provider.id, p.provider.name);
      const off = targets.filter((t) => !samePlacement(toPlacement(findStaffPosition(live, t.half, t.staffId), providerNames), t.to));
      if (off.length === 0) break;
      for (const t of off) {
        if (!isOpen(live, t.half, t.to.office) || !(await writePlacement(day.date, t.half, t.staffId, t.to))) {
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
