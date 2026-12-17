import { prisma } from "./prisma";
import { findStaffPosition, getDaySchedule, staffAbsenceMatches, type DaySchedule } from "./schedule";
import { officeCap, officeLoad, planChangeKey, planWeek, type PlanMetrics, type ProviderChange } from "./suggestedWeek";
import { setStaffHalfOut } from "./staffAbsence";
import { addMonths, calendarMonthOf, monthWeekdays, weekDates } from "./date";
import { sameSpot, type BoardSpot } from "./boardSpot";
import { HALVES, OFFICES, OFFICE_STAPLES, type Half, type Office } from "./types";

export type { BoardSpot };

// The proposed-schedule grid (components/SuggestedWeekView.tsx): the whole
// week as 10 rows (each weekday's morning and afternoon) by 4 columns (Out,
// Bethesda, Germantown, Unassigned), with everyone working that half in
// exactly one cell of its row. It starts from the planner's suggestion
// (lib/suggestedWeek.ts) and a manager drags people around from there; on
// submit, every spot that differs from the live schedule is written here.

// staple: the office this person is a fixture of (OFFICE_STAPLES), shown as
// a white (Bethesda) or black (Germantown) pill.
export type BoardPerson = { id: string; name: string; color: string; isXray: boolean; canScribe: boolean; staple: Office | null };

export type BoardHalf = {
  open: Record<Office, boolean>;
  providers: Record<Office, { id: string; name: string }[]>;
  // Everyone in this row, by staffId: where the live schedule has them, and
  // where the planner would put them.
  current: Record<string, BoardSpot>;
  proposed: Record<string, BoardSpot>;
  // Why the planner moved someone, for the ones it did.
  reasons: Record<string, string>;
  // Each office's share of the half's work and the most rooming it can use,
  // for flagging an uneven half as people are moved (see roomingDeviation).
  load: Record<Office, number>;
  cap: Record<Office, number>;
};

export type BoardDay = {
  date: string;
  // Set for a day that can't be changed here (a past day, a closed holiday).
  locked: string | null;
  halves: Record<Half, BoardHalf> | null;
};

// Days out per person (a half day counts 0.5), listed under the grid so
// the manager can see who's had little or no time off lately. `month` is
// the month the week belongs to (calendarMonthOf), `recent` that month and
// the two before it, booked days later in the month included.
export type TimeOff = {
  monthLabel: string;
  recentLabel: string;
  rows: { id: string; month: number; recent: number }[];
};

export type WeekBoard = {
  monday: string;
  people: BoardPerson[];
  timeOff: TimeOff;
  days: BoardDay[];
  providerChanges: ProviderChange[];
  before: PlanMetrics;
  after: PlanMetrics;
};

// Everyone in one half of a live day: placed somewhere, out, or present but
// placed nowhere.
function liveSpots(day: DaySchedule, half: Half): Record<string, BoardSpot> {
  const spots: Record<string, BoardSpot> = {};
  for (const office of OFFICES) {
    const slot = day.halves[half][office];
    for (const p of slot.providers) if (p.scribe) spots[p.scribe.staffId] = { kind: "PLACED", office, role: "SCRIBE", providerId: p.provider.id };
    for (const r of slot.rooming) spots[r.staffId] ??= { kind: "PLACED", office, role: "ROOMING", providerId: null };
    for (const x of slot.xray) spots[x.staffId] ??= { kind: "PLACED", office, role: "XRAY", providerId: null };
  }
  for (const a of day.absent[half]) spots[a.id] ??= { kind: "OUT" };
  for (const u of day.unassigned[half]) spots[u.id] ??= { kind: "FREE" };
  for (const f of day.floating[half]) spots[f.id] ??= { kind: "FREE" };
  return spots;
}

function spotOf(day: DaySchedule, half: Half, staffId: string): BoardSpot {
  const pos = findStaffPosition(day, half, staffId);
  if (pos) return { kind: "PLACED", office: pos.office, role: pos.role, providerId: pos.providerId };
  return day.absent[half].some((a) => a.id === staffId) ? { kind: "OUT" } : { kind: "FREE" };
}

// People never shown as Unassigned: Joanna manages the schedule rather than
// working a spot on it. She still shows wherever she's actually placed or
// out.
const HIDDEN_WHEN_FREE = new Set(["Joanna"]);

export async function buildWeekBoard(monday: string): Promise<WeekBoard> {
  const [{ plan, schedules }, staff] = await Promise.all([planWeek(monday), prisma.staff.findMany({ where: { active: true } })]);
  const inBoard = new Set<string>();
  const hidden = staff.filter((s) => HIDDEN_WHEN_FREE.has(s.name)).map((s) => s.id);

  const days: BoardDay[] = plan.days.map((planDay, i) => {
    if (!planDay.halves) return { date: planDay.date, locked: planDay.skipped ?? "Closed", halves: null };
    const day = schedules[i];
    const halves = {} as Record<Half, BoardHalf>;
    for (const half of HALVES) {
      const current = liveSpots(day, half);
      const proposed: Record<string, BoardSpot> = { ...current };
      const reasons: Record<string, string> = {};
      if (!planDay.skipped) {
        for (const cell of planDay.halves[half].cells) {
          if (!cell.changed || !(cell.staffId in current)) continue;
          const s = cell.suggested;
          proposed[cell.staffId] = s ? { kind: "PLACED", office: s.office, role: s.role, providerId: s.providerId } : { kind: "FREE" };
          const change = plan.changes.find((c) => c.key === planChangeKey(planDay.date, half, cell.staffId));
          if (change) reasons[cell.staffId] = change.reason;
        }
      }
      for (const id of hidden) {
        if (current[id]?.kind === "FREE" && proposed[id]?.kind === "FREE") {
          delete current[id];
          delete proposed[id];
        }
      }
      for (const id of Object.keys(current)) inBoard.add(id);
      const open = {} as Record<Office, boolean>;
      const providers = {} as Record<Office, { id: string; name: string }[]>;
      for (const o of OFFICES) {
        providers[o] = day.halves[half][o].providers.map((p) => ({ id: p.provider.id, name: p.provider.name }));
        open[o] = providers[o].length > 0;
      }
      halves[half] = { open, providers, current, proposed, reasons, load: officeLoad(day, half), cap: officeCap(day, half) };
    }
    return { date: planDay.date, locked: planDay.skipped, halves };
  });

  const people = staff
    .filter((s) => inBoard.has(s.id))
    .map((s) => ({ id: s.id, name: s.name, color: s.color, isXray: s.kind === "XRAY", canScribe: s.canScribe, staple: OFFICE_STAPLES[s.name] ?? null }))
    .sort((a, b) => a.name.localeCompare(b.name));

  const timeOff = await buildTimeOff(monday, people.map((p) => p.id));

  return { monday, people, timeOff, days, providerChanges: plan.providerChanges, before: plan.before, after: plan.after };
}

const monthShort = (firstOfMonth: string) =>
  new Date(`${firstOfMonth}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", timeZone: "UTC" });

async function buildTimeOff(monday: string, staffIds: string[]): Promise<TimeOff> {
  const month = calendarMonthOf(monday);
  const first = addMonths(month, -2);
  const monthDays = new Set(monthWeekdays(month));
  const recentDays = new Set([...monthWeekdays(first), ...monthWeekdays(addMonths(month, -1)), ...monthDays]);
  const sorted = [...recentDays].sort();
  const rows = await prisma.staffAbsence.findMany({
    where: { staffId: { in: staffIds }, date: { gte: sorted[0], lte: sorted[sorted.length - 1] } },
  });
  // A person's halves out on each day: a whole-day row, a half row, or a
  // coming-in/leaving time that takes out a whole half (staffAbsenceMatches).
  // Running late or leaving a bit early doesn't count.
  const out = new Map<string, Set<string>>();
  for (const r of rows) {
    if (!recentDays.has(r.date)) continue;
    for (const half of HALVES) {
      if (!staffAbsenceMatches(half, r)) continue;
      const key = `${r.staffId}|${r.date}`;
      if (!out.has(key)) out.set(key, new Set());
      out.get(key)!.add(half);
    }
  }
  const totals = new Map(staffIds.map((id) => [id, { id, month: 0, recent: 0 }]));
  for (const [key, halves] of out) {
    const [staffId, date] = key.split("|");
    const t = totals.get(staffId);
    if (!t) continue;
    t.recent += halves.size / 2;
    if (monthDays.has(date)) t.month += halves.size / 2;
  }
  return {
    monthLabel: monthShort(month),
    recentLabel: `${monthShort(first)}–${monthShort(month)}`,
    rows: [...totals.values()],
  };
}

export type BoardMove = { date: string; half: Half; staffId: string; from: BoardSpot; to: BoardSpot };

export function parseSpot(raw: unknown): BoardSpot | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (r.kind === "OUT" || r.kind === "FREE") return { kind: r.kind };
  if (r.kind !== "PLACED") return null;
  if (!OFFICES.includes(r.office as Office)) return null;
  if (r.role !== "ROOMING" && r.role !== "SCRIBE" && r.role !== "XRAY") return null;
  const providerId = r.role === "SCRIBE" ? r.providerId : null;
  if (r.role === "SCRIBE" && (typeof providerId !== "string" || !providerId)) return null;
  return { kind: "PLACED", office: r.office as Office, role: r.role, providerId: (providerId as string | null) ?? null };
}

// Puts one person in one spot for one half, the same way the rest of the
// app would: an absence row for Out, an AutoOverride (and no Assignment)
// for Unassigned — the same as someone taking themselves off a computed
// spot on Home — and an Assignment row for a placement.
async function writeSpot(date: string, half: Half, staffId: string, to: BoardSpot) {
  if (to.kind === "OUT") {
    await setStaffHalfOut(staffId, date, half, true);
    await prisma.assignment.deleteMany({ where: { staffId, date, half } });
    return;
  }
  await setStaffHalfOut(staffId, date, half, false);
  if (to.kind === "FREE") {
    await prisma.assignment.deleteMany({ where: { staffId, date, half } });
    await prisma.autoOverride.upsert({ where: { staffId_date_half: { staffId, date, half } }, create: { staffId, date, half }, update: {} });
    return;
  }
  if (to.role === "SCRIBE") {
    // One scribe per doctor: whoever had the spot by an explicit row has
    // their own move in the same batch (or is pinned back afterwards).
    await prisma.assignment.deleteMany({ where: { date, half, role: "SCRIBE", providerId: to.providerId, NOT: { staffId } } });
  }
  await prisma.assignment.upsert({
    where: { staffId_date_half: { staffId, date, half } },
    create: { date, half, office: to.office, role: to.role, staffId, providerId: to.providerId },
    update: { office: to.office, role: to.role, providerId: to.providerId },
  });
}

// Writes the grid. Each move carries where the person was when the page
// loaded (`from`); one whose live spot has since changed to something else
// (they called out in the meantime, say) is skipped rather than overwriting
// that. Everyone else on an affected day is held where they were: the
// computed defaults react to who's where, so moving one person can
// otherwise nudge another, and those get pinned back.
export async function applyWeekBoard(monday: string, moves: BoardMove[]) {
  const dates = new Set(weekDates(monday));
  let applied = 0;
  let skipped = 0;
  let pinned = 0;

  const byDate = new Map<string, BoardMove[]>();
  for (const m of moves) {
    if (!dates.has(m.date)) {
      skipped++;
      continue;
    }
    byDate.set(m.date, [...(byDate.get(m.date) ?? []), m]);
  }

  for (const [date, dayMoves] of byDate) {
    const before = await getDaySchedule(date);
    const held = new Map<string, BoardSpot>(); // `${half}|${staffId}` -> spot to hold
    for (const half of HALVES) for (const [id, spot] of Object.entries(liveSpots(before, half))) held.set(`${half}|${id}`, spot);

    const targets: BoardMove[] = [];
    for (const m of dayMoves) {
      const live = spotOf(before, m.half, m.staffId);
      const closed = m.to.kind === "PLACED" && before.halves[m.half][m.to.office].providers.length === 0;
      if (closed || (!sameSpot(live, m.from) && !sameSpot(live, m.to))) {
        skipped++;
        continue;
      }
      held.delete(`${m.half}|${m.staffId}`);
      targets.push(m);
    }
    if (targets.length === 0) continue;

    // Free spots up first, so a placement never lands on someone about to
    // leave it.
    const order = (m: BoardMove) => (m.to.kind === "PLACED" ? 1 : 0);
    for (const m of [...targets].sort((a, b) => order(a) - order(b))) await writeSpot(date, m.half, m.staffId, m.to);

    let live = await getDaySchedule(date);
    for (let round = 0; round < 2; round++) {
      let wrote = false;
      for (const m of targets) {
        if (sameSpot(spotOf(live, m.half, m.staffId), m.to)) continue;
        await writeSpot(date, m.half, m.staffId, m.to);
        wrote = true;
      }
      for (const [key, spot] of held) {
        const [half, staffId] = key.split("|") as [Half, string];
        if (sameSpot(spotOf(live, half, staffId), spot)) continue;
        await writeSpot(date, half, staffId, spot);
        if (round === 0) pinned++;
        wrote = true;
      }
      if (!wrote) break;
      live = await getDaySchedule(date);
    }
    for (const m of targets) {
      if (sameSpot(spotOf(live, m.half, m.staffId), m.to)) applied++;
      else skipped++;
    }
  }

  return { applied, skipped, pinned };
}
