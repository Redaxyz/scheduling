import { prisma } from "./prisma";
import { weekDates, weekdayIndex } from "./date";
import { federalHolidayName } from "./holidays";
import { arriveNote, leaveNote } from "./timing";
import { worksOn } from "./staffDates";
import { HALVES, OFFICES, providerBusynessTier, SCRIBE_PRIORITY, type Half, type Office, type Role } from "./types";

export type ProviderCell = {
  provider: { id: string; name: string; initials: string; lateMinutes: number | null };
  // assignmentId is set only for an explicit substitute (a real Assignment
  // row, removable via DELETE); null for a computed default (dedicated or
  // fallback), removable instead via an AutoOverride.
  scribe: { staffId: string; name: string; color: string; substitute: boolean; assignmentId: string | null; lateMinutes: number | null; timing: string | null } | null;
};

export type AssignmentCell = {
  id: string;
  role: string;
  staffId: string;
  name: string;
  color: string;
  providerId: string | null;
  providerName: string | null;
  lateMinutes: number | null;
  // Display note for a staffer's custom arrival/departure that half
  // ("in 10:30" / "out 3:00" / legacy "30m late") — see lib/timing.ts.
  timing: string | null;
  // true for a computed default placement (scribe fallback / dedicated aid)
  // rather than a manually-created Assignment row — not removable via the UI.
  auto: boolean;
  // true if this placement is a specific commitment (scribing a doctor,
  // doing x-ray, or a standing default-rooming duty) that should block
  // manager reassignment until removed; false for generic/ad-hoc rooming,
  // which stays freely reassignable (see `reassignable` on DaySchedule).
  hardCommitment: boolean;
  // Mirrors Staff.addableByAnyone — a floating backup (e.g. Lester) who
  // doesn't use the app to manage their own spot, so anyone (not just a
  // manager or the person themself) can pull them out of a slot too.
  addableByAnyone: boolean;
};

export type HalfSlot = {
  office: Office;
  half: Half;
  providers: ProviderCell[];
  rooming: AssignmentCell[];
  xray: AssignmentCell[];
  // Backup x-ray techs eligible right now for this office+half (their
  // designated primary is out) — distinct from the generic free-staff list
  // since eligibility here is conditional, not just "not otherwise busy".
  xrayEligible: FreeStaffMember[];
  staffCount: number;
};

export type DaySchedule = {
  date: string;
  weekday: number | null;
  // The holiday's name when the office is closed for it (a federal holiday
  // not toggled open on the Calendar tab): nobody is placed anywhere.
  closed?: string | null;
  halves: Record<Half, Record<Office, HalfSlot>>;
  // Active staff, per half, who are present (not absent) but currently
  // placed nowhere — not a scribe, not in rooming, not doing x-ray, at
  // either office. Includes x-ray techs (unlike the generic free-staff
  // pool, which excludes them since they can't self-place into other
  // roles). Excludes no-login resources (e.g. Lester) and PA-C staff
  // shadow-records that share a name with a Provider — those are tracked
  // as providers, not via staff role placement.
  unassigned: Record<Half, { id: string; name: string }[]>;
  // Like `unassigned`, but generic rooming/support doesn't count as a
  // placement — only being someone's scribe or doing x-ray does. Used to
  // gate the manager's "add anyone" picker: someone just doing rooming is
  // still offerable elsewhere without an explicit remove-first step, since
  // rooming isn't a specific commitment the way scribing or x-ray is.
  reassignable: Record<Half, { id: string; name: string }[]>;
  // Out of office: staff absent for the WHOLE day (both halves), listed on
  // Home so a day's full-day absences are visible at a glance.
  ooo: { id: string; name: string }[];
  // Out for that half (a half-day or whole-day absence; a coming-in/leaving
  // time only when it takes out the whole half) — the per-half version of
  // `ooo`, used by the proposed-schedule grid's Out column.
  absent: Record<Half, { id: string; name: string }[]>;
  // Floating backups anyone can add (Staff.addableByAnyone) who don't use
  // the app themselves (e.g. Lester): present and placed nowhere this half.
  // Kept out of `unassigned` so they never show up as self-service options;
  // listed only on the proposed-schedule grid's Unassigned column, so a
  // manager can drag them in when the week is short-staffed.
  floating: Record<Half, { id: string; name: string }[]>;
};

export type FreeStaffMember = {
  id: string;
  name: string;
  kind: string;
  canScribe: boolean;
  homeOffice: Office | null;
  dedicatedProviderName: string | null;
  reason: string;
  // If true, anyone can add this person (not just themselves) — e.g. Lester.
  addableByAnyone: boolean;
};

function absenceMatches(half: Half, absenceHalf: string) {
  return absenceHalf === "ALL" || absenceHalf === half;
}

// Staff rows can also be CUSTOM coming-in / leaving times. Those don't block
// the half the person is partly there for, but they do take out a half the
// person misses entirely: leaving at or before noon means no afternoon, and
// coming in at or after noon means no morning.
export function staffAbsenceMatches(half: Half, row: { half: string; arriveAt: string | null; leaveAt: string | null }) {
  if (absenceMatches(half, row.half)) return true;
  if (row.half !== "CUSTOM") return false;
  if (half === "PM") return row.leaveAt !== null && row.leaveAt <= "12:00";
  return row.arriveAt !== null && row.arriveAt >= "12:00";
}

// Which half a staffer's leaving time shows in — "out 10:30" belongs on the
// morning, "out 3:00" on the afternoon.
function leaveHalf(leaveAt: string): Half {
  return leaveAt <= "12:00" ? "AM" : "PM";
}

function scribeRank(name: string) {
  const i = SCRIBE_PRIORITY.indexOf(name);
  return i === -1 ? SCRIBE_PRIORITY.length : i;
}

export type OfficeLoadStats = {
  doctors: number;
  // Non-x-ray support staff currently at that office: scribes placed with a
  // provider + generic rooming. X-ray techs are deliberately excluded.
  support: number;
  // Lowest providerBusynessTier among that office's active doctors this
  // half (lower = busier); Infinity if the office has no doctors at all.
  busiestTier: number;
};

// Where a scribe whose own doctor is out should autopopulate to, given each
// office's current load this half. Null only when neither office has a
// doctor at all (nowhere to send them).
//   1. Equal doctor count at both offices -> whichever has fewer non-x-ray
//      support staff.
//   2. Different doctor count -> whichever has the worse support-staff-per-
//      doctor ratio (so 4 staff for 2 doctors loses out to 3 staff for 1 —
//      the 4-staff office is still thinner per doctor).
//   3. Still tied -> whichever office's busiest doctor ranks higher (see
//      providerBusynessTier) — a busier doctor's office gets more use out of
//      the extra hand.
export function pickAutopopulateOffice(stats: Record<Office, OfficeLoadStats>): Office | null {
  const open = OFFICES.filter((o) => stats[o].doctors > 0);
  if (open.length === 0) return null;

  // Negative => x is needier (should receive the scribe) than y.
  const compareNeed = (x: Office, y: Office) => {
    const a = stats[x];
    const b = stats[y];
    if (a.doctors === b.doctors) {
      if (a.support !== b.support) return a.support - b.support;
    } else {
      const ratioX = a.support / a.doctors;
      const ratioY = b.support / b.doctors;
      if (ratioX !== ratioY) return ratioX - ratioY;
    }
    return a.busiestTier - b.busiestTier;
  };

  return open.reduce((best, o) => (compareNeed(o, best) < 0 ? o : best));
}

type ScheduleSlotRow = { providerId: string; half: string; office: string | null; surgery: boolean };
type ProviderAbsenceRow = { providerId: string; half: string };
type ProviderAutoOverrideRow = { providerId: string; half: string };
type ScribeFallbackRow = {
  staffId: string;
  weekday: number;
  half: string;
  office: string;
  conditionalProviderId: string | null;
  conditionalRequireActive: boolean | null;
  targetProviderId: string | null;
};
type XrayBackupStaffRow = {
  id: string;
  name: string;
  kind: string;
  canScribe: boolean;
  homeOffice: string | null;
  addableByAnyone: boolean;
  defaultXrayOffice: string | null;
  xrayBackupAs: { primaryStaffId: string }[];
};

// Who's eligible to self-add as X-ray for `office`+`half` right now: the
// office's own default tech, if they're free but not currently placed there
// (e.g. they changed away and want back in); either default tech at the
// OTHER office too, freely, not just when the other primary is out — Cindy
// and Shelby aren't location-locked to their own office; or anyone
// certified as a backup (e.g. Charlie/Mark, or a floating backup like
// Lester) — certified backups are always eligible, not just when their
// primary is out. Nobody here who's themselves absent/already assigned.
function computeXrayEligible(
  office: Office,
  half: Half,
  staff: XrayBackupStaffRow[],
  isStaffAbsent: (staffId: string, half: Half) => boolean,
  isStaffAssigned: (staffId: string, half: Half) => boolean,
  isOverridden: (staffId: string, half: Half) => boolean
): FreeStaffMember[] {
  const nameById = new Map(staff.map((s) => [s.id, s.name]));
  const result: FreeStaffMember[] = [];
  for (const s of staff) {
    if (isStaffAbsent(s.id, half) || isStaffAssigned(s.id, half)) continue;

    if (s.defaultXrayOffice === office && isOverridden(s.id, half)) {
      result.push({
        id: s.id,
        name: s.name,
        kind: s.kind,
        canScribe: s.canScribe,
        homeOffice: (s.homeOffice as Office | null) ?? null,
        dedicatedProviderName: null,
        reason: "Your usual spot",
        addableByAnyone: s.addableByAnyone,
      });
      continue;
    }

    if (s.defaultXrayOffice && s.defaultXrayOffice !== office) {
      result.push({
        id: s.id,
        name: s.name,
        kind: s.kind,
        canScribe: s.canScribe,
        homeOffice: (s.homeOffice as Office | null) ?? null,
        dedicatedProviderName: null,
        reason: "Certified x-ray tech",
        addableByAnyone: s.addableByAnyone,
      });
      continue;
    }

    if (s.xrayBackupAs.length === 0) continue;

    const outPrimaries = s.xrayBackupAs.filter((b) => isStaffAbsent(b.primaryStaffId, half));
    const allPrimaryNames = s.xrayBackupAs.map((b) => nameById.get(b.primaryStaffId) ?? "someone").join(" / ");
    const reason =
      outPrimaries.length > 0
        ? `Backing up ${outPrimaries.map((b) => nameById.get(b.primaryStaffId) ?? "someone").join(" or ")}`
        : `Certified backup (usually ${allPrimaryNames})`;
    result.push({
      id: s.id,
      name: s.name,
      kind: s.kind,
      canScribe: s.canScribe,
      homeOffice: (s.homeOffice as Office | null) ?? null,
      dedicatedProviderName: null,
      reason,
      addableByAnyone: s.addableByAnyone,
    });
  }
  return result;
}

// Shared "who's actually working, and where" logic for a day's recurring
// template + one-off absences — used by both exports below. A provider
// counts as absent either from an explicit ProviderAbsence row, or (absent
// that too) from their own template defaulting to surgery this weekday+half
// (see ProviderScheduleSlot.surgery) unless a ProviderAutoOverride opts this
// specific date back to present.
function buildActivity(
  scheduleSlots: ScheduleSlotRow[],
  providerAbsences: ProviderAbsenceRow[],
  providerAutoOverrides: ProviderAutoOverrideRow[] = []
) {
  const isOverridden = (providerId: string, half: Half) =>
    providerAutoOverrides.some((o) => o.providerId === providerId && o.half === half);

  const defaultsToSurgery = (providerId: string, half: Half) =>
    scheduleSlots.some((s) => s.providerId === providerId && s.half === half && s.surgery);

  const isAbsent = (providerId: string, half: Half) => {
    if (providerAbsences.some((a) => a.providerId === providerId && absenceMatches(half, a.half))) return true;
    return !isOverridden(providerId, half) && defaultsToSurgery(providerId, half);
  };

  const isActive = (providerId: string, half: Half) =>
    scheduleSlots.some((s) => s.providerId === providerId && s.half === half && s.office !== null) &&
    !isAbsent(providerId, half);

  const activeOffice = (providerId: string, half: Half): Office | null => {
    const slot = scheduleSlots.find((s) => s.providerId === providerId && s.half === half && s.office !== null);
    if (!slot || isAbsent(providerId, half)) return null;
    return slot.office as Office;
  };

  return { isAbsent, isActive, activeOffice };
}

// Resolve a scribe's fallback row for a weekday+half, evaluating any
// cross-provider condition (and, for a provider-targeted row, that the
// target provider is actually active this half) against real activity.
// Returns null if nothing applies.
function resolveFallback(
  fallbacks: ScribeFallbackRow[],
  staffId: string,
  weekday: number,
  half: Half,
  isActive: (providerId: string, half: Half) => boolean
): ScribeFallbackRow | null {
  const rows = fallbacks.filter((f) => f.staffId === staffId && f.weekday === weekday && f.half === half);
  return (
    rows.find((r) => {
      if (r.conditionalProviderId && isActive(r.conditionalProviderId, half) !== r.conditionalRequireActive) return false;
      if (r.targetProviderId && !isActive(r.targetProviderId, half)) return false;
      return true;
    }) ?? null
  );
}

export async function getDaySchedule(date: string): Promise<DaySchedule> {
  const weekday = weekdayIndex(date);

  // A closed holiday: no doctors, no staff, nobody listed as free.
  const holiday = federalHolidayName(date);
  if (holiday && !(await prisma.holidayOverride.findUnique({ where: { date } }))) return closedDay(date, weekday, holiday);

  const [
    templateSlots,
    providerAbsences,
    providerAutoOverrides,
    providerOfficeOverrides,
    allStaff,
    staffAbsences,
    allAssignments,
    scribeFallbacks,
    autoOverrides,
    allProviders,
    staffTemplateSlots,
    optedInRows,
  ] = await Promise.all([
    weekday === null
      ? Promise.resolve([])
      : prisma.providerScheduleSlot.findMany({
          where: { weekday },
          include: { provider: true },
        }),
    prisma.providerAbsence.findMany({ where: { date } }),
    prisma.providerAutoOverride.findMany({ where: { date } }),
    prisma.providerOfficeOverride.findMany({ where: { date } }),
    prisma.staff.findMany({
      where: { active: true },
      include: { dedicatedProvider: true, xrayBackupAs: true },
    }),
    prisma.staffAbsence.findMany({ where: { date } }),
    prisma.assignment.findMany({ where: { date }, include: { staff: true, provider: true } }),
    weekday === null ? Promise.resolve([]) : prisma.scribeFallback.findMany({ where: { weekday } }),
    prisma.autoOverride.findMany({ where: { date } }),
    prisma.provider.findMany({ where: { active: true }, select: { name: true } }),
    weekday === null ? Promise.resolve([]) : prisma.staffScheduleSlot.findMany({ where: { weekday }, include: { provider: true } }),
    // Opted-in status is per PERSON, not per weekday — someone with a
    // template row on any other day has still fully switched over, even if
    // today happens to be a gap (= off duty) in what they filled in.
    prisma.staffScheduleSlot.findMany({ select: { staffId: true }, distinct: ["staffId"] }),
  ]);
  // A one-off office override moves the doctor to the chosen office (and off
  // their usual template surgery half) for this date, without touching the
  // recurring template. Every downstream lookup uses these effective slots.
  const scheduleSlots = templateSlots.map((s) => {
    const override = providerOfficeOverrides.find((o) => o.providerId === s.providerId && o.date === date && o.half === s.half);
    return override ? { ...s, office: override.office as Office, surgery: false } : s;
  });
  const providerNames = new Set(allProviders.map((p) => p.name));
  const optedInStaffIds = new Set(optedInRows.map((r) => r.staffId));
  const templateSlotFor = (staffId: string, half: Half) => staffTemplateSlots.find((t) => t.staffId === staffId && t.half === half);

  const { isAbsent: isProviderAbsent, isActive: isProviderActive } = buildActivity(scheduleSlots, providerAbsences, providerAutoOverrides);

  // An office with no provider working this half is closed: nobody's placed
  // there, so everyone planned for it stays free to be added elsewhere. A
  // placement made before it closed is only set aside, not deleted, so it
  // comes back if a provider returns.
  const isOfficeOpen = (office: string, half: string) =>
    scheduleSlots.some((s) => s.office === office && s.half === half && !isProviderAbsent(s.providerId, half as Half));
  const staff = allStaff.filter((s) => worksOn(s.name, date));
  const assignments = allAssignments.filter((a) => isOfficeOpen(a.office, a.half) && worksOn(a.staff.name, date));

  const isStaffAbsent = (staffId: string, half: Half) =>
    staffAbsences.some((a) => a.staffId === staffId && staffAbsenceMatches(half, a));
  const isStaffAssigned = (staffId: string, half: Half) => assignments.some((a) => a.staffId === staffId && a.half === half);
  // A backup x-ray assignment doesn't use up the person's whole half the way
  // any other assignment would — Mark/Charlie's default rooming duty stays
  // filled underneath them while they're covering x-ray for an absent
  // primary, instead of quietly going unstaffed for that half.
  const isAssignedToNonXray = (staffId: string, half: Half) =>
    assignments.some((a) => a.staffId === staffId && a.half === half && a.role !== "XRAY");
  // Staff who opted OUT of one of their own computed defaults for this half
  // (see AutoOverride) — they're treated as not-defaulted, free to self-place.
  const isOverridden = (staffId: string, half: Half) => autoOverrides.some((o) => o.staffId === staffId && o.half === half);
  // A CUSTOM absence doesn't block anything (see absenceMatches) — it's just
  // a running-late note, surfaced next to the person's name in the UI.
  // "Running late" only ever describes the START of the day — nobody's
  // afternoon is delayed by a morning tardiness — so it only ever applies
  // to the AM half, regardless of which half the CUSTOM row happens to be
  // stored against.
  const lateStaffMinutes = (staffId: string, half: Half) =>
    half === "AM" ? (staffAbsences.find((a) => a.staffId === staffId && a.half === "CUSTOM")?.lateMinutes ?? null) : null;
  // Morning shows the coming-in time, afternoon the leaving time — same
  // half-of-day rule as lateStaffMinutes above.
  const staffTiming = (staffId: string, half: Half) => {
    const row = staffAbsences.find((a) => a.staffId === staffId && a.half === "CUSTOM");
    if (!row) return null;
    const leave = row.leaveAt && leaveHalf(row.leaveAt) === half ? leaveNote(row.leaveAt) : null;
    const arrive = half === "AM" ? arriveNote(row.arriveAt, row.lateMinutes) : null;
    return [arrive, leave].filter(Boolean).join(" · ") || null;
  };
  const lateProviderMinutes = (providerId: string, half: Half) =>
    half === "AM" ? (providerAbsences.find((a) => a.providerId === providerId && a.half === "CUSTOM")?.lateMinutes ?? null) : null;

  // A scribe whose own doctor doesn't need them this half, but who has a
  // fallback row naming `providerId` as their target — e.g. Reda defaults to
  // Brian on Friday PM whenever Christo doesn't need her. Opted-in staff
  // (see StaffScheduleSlot) skip this legacy path entirely — their personal
  // template is the only source of truth once they have one.
  const resolveTargetScribe = (providerId: string, half: Half) => {
    if (weekday === null) return null;
    for (const s of staff) {
      if (optedInStaffIds.has(s.id)) continue;
      if (!s.dedicatedProviderId || isProviderActive(s.dedicatedProviderId, half)) continue;
      if (isStaffAbsent(s.id, half) || isStaffAssigned(s.id, half) || isOverridden(s.id, half)) continue;
      const row = resolveFallback(scribeFallbacks, s.id, weekday, half, isProviderActive);
      if (row?.targetProviderId === providerId) return { staffId: s.id, name: s.name, color: s.color };
    }
    return null;
  };

  // A staff member's own weekly template naming `providerId` as who they
  // scribe for this exact weekday+half — the self-service replacement for
  // dedicatedProviderId, checked only for staff who've opted in.
  const resolveTemplateScribe = (providerId: string, half: Half) => {
    for (const s of staff) {
      if (!optedInStaffIds.has(s.id)) continue;
      if (isStaffAbsent(s.id, half) || isStaffAssigned(s.id, half) || isOverridden(s.id, half)) continue;
      const slot = templateSlotFor(s.id, half);
      if (slot?.role === "SCRIBE" && slot.providerId === providerId) return { staffId: s.id, name: s.name, color: s.color };
    }
    return null;
  };

  // A doctor's dedicated scribe (Staff.dedicatedProviderId) is the default
  // scribe whenever both are in — for opted-in staff too, whatever their
  // personal template says about the rest of the half (a generic Rooming/
  // X-ray row, or no row at all, never takes them off their own doctor).
  // It only backs off when they're absent, were manually removed for the
  // half (an AutoOverride), are already explicitly placed somewhere
  // (a real Assignment), or their own template has them explicitly scribing
  // a DIFFERENT provider this half. With more than one scribe dedicated to
  // the same doctor, the first one who's actually available gets it.
  const resolveDedicatedScribe = (providerId: string, half: Half) => {
    for (const dedicated of staff) {
      if (dedicated.dedicatedProviderId !== providerId) continue;
      if (isStaffAbsent(dedicated.id, half) || isOverridden(dedicated.id, half) || isStaffAssigned(dedicated.id, half)) continue;
      if (optedInStaffIds.has(dedicated.id)) {
        const slot = templateSlotFor(dedicated.id, half);
        if (slot?.role === "SCRIBE" && slot.providerId !== providerId) continue;
      }
      return dedicated;
    }
    return null;
  };

  const halves = {} as Record<Half, Record<Office, HalfSlot>>;
  const unassigned = {} as Record<Half, { id: string; name: string }[]>;
  const reassignable = {} as Record<Half, { id: string; name: string }[]>;
  const floating = {} as Record<Half, { id: string; name: string }[]>;

  for (const half of HALVES) {
    halves[half] = {} as Record<Office, HalfSlot>;

    // Who this half's dedicated-scribe fallback (see resolveDedicatedScribe)
    // will actually claim, across both offices — computed up front so the
    // opted-in staff's own generic Rooming/X-ray template entries (below)
    // can skip anyone about to be placed as a scribe instead, rather than
    // double-booking them in both places at once.
    const dedicatedScribeClaimedIds = new Set<string>();
    for (const office of OFFICES) {
      for (const s of scheduleSlots) {
        if (s.office !== office || s.half !== half || isProviderAbsent(s.providerId, half)) continue;
        const explicitSub = assignments.some((a) => a.role === "SCRIBE" && a.providerId === s.providerId && a.half === half);
        if (explicitSub || resolveTemplateScribe(s.providerId, half)) continue;
        const dedicated = resolveDedicatedScribe(s.providerId, half);
        if (dedicated) dedicatedScribeClaimedIds.add(dedicated.id);
      }
    }

    for (const office of OFFICES) {
      // Physicians (named "Dr. ...") list before the PAs.
      const isPA = (s: (typeof scheduleSlots)[number]) => !s.provider.name.startsWith("Dr.");
      const activeSlots = scheduleSlots
        .filter((s) => s.office === office && s.half === half && !isProviderAbsent(s.providerId, half))
        .sort((a, b) => Number(isPA(a)) - Number(isPA(b)));

      const providers: ProviderCell[] = activeSlots.map((s) => {
        const explicitSub = assignments.find(
          (a) => a.role === "SCRIBE" && a.providerId === s.providerId && a.half === half
        );
        const templateScribe = resolveTemplateScribe(s.providerId, half);
        const dedicated = explicitSub || templateScribe ? null : resolveDedicatedScribe(s.providerId, half);

        let scribe: ProviderCell["scribe"] = null;
        if (explicitSub) {
          scribe = {
            staffId: explicitSub.staffId,
            name: explicitSub.staff.name,
            color: explicitSub.staff.color,
            substitute: true,
            assignmentId: explicitSub.id,
            lateMinutes: lateStaffMinutes(explicitSub.staffId, half),
            timing: staffTiming(explicitSub.staffId, half),
          };
        } else if (templateScribe) {
          scribe = {
            staffId: templateScribe.staffId,
            name: templateScribe.name,
            color: templateScribe.color,
            substitute: false,
            assignmentId: null,
            lateMinutes: lateStaffMinutes(templateScribe.staffId, half),
            timing: staffTiming(templateScribe.staffId, half),
          };
        } else if (dedicated) {
          scribe = {
            staffId: dedicated.id,
            name: dedicated.name,
            color: dedicated.color,
            substitute: false,
            assignmentId: null,
            lateMinutes: lateStaffMinutes(dedicated.id, half),
            timing: staffTiming(dedicated.id, half),
          };
        } else {
          const target = resolveTargetScribe(s.providerId, half);
          if (target) {
            scribe = {
              staffId: target.staffId,
              name: target.name,
              color: target.color,
              substitute: false,
              assignmentId: null,
              lateMinutes: lateStaffMinutes(target.staffId, half),
              timing: staffTiming(target.staffId, half),
            };
          }
        }

        return {
          provider: {
            id: s.providerId,
            name: s.provider.name,
            initials: s.provider.initials,
            lateMinutes: lateProviderMinutes(s.providerId, half),
          },
          scribe,
        };
      });

      const officeAssignments = assignments.filter((a) => a.office === office && a.half === half);
      const toCell = (a: (typeof officeAssignments)[number]): AssignmentCell => ({
        id: a.id,
        role: a.role,
        staffId: a.staffId,
        name: a.staff.name,
        color: a.staff.color,
        providerId: a.providerId ?? null,
        providerName: a.provider?.name ?? null,
        lateMinutes: lateStaffMinutes(a.staffId, half),
        timing: staffTiming(a.staffId, half),
        auto: false,
        hardCommitment: a.role === "XRAY",
        addableByAnyone: a.staff.addableByAnyone,
      });

      // Computed default presence: a dedicated scribe falling back to this
      // office as generic support (own doctor not active this half) goes in
      // the office-wide rooming list. Can be opted out of via AutoOverride,
      // which also frees them up elsewhere.
      const autoRoomingEntries: AssignmentCell[] = [];
      if (weekday !== null) {
        for (const s of staff) {
          if (optedInStaffIds.has(s.id)) continue;
          if (isStaffAbsent(s.id, half) || isStaffAssigned(s.id, half) || isOverridden(s.id, half)) continue;
          if (!s.dedicatedProviderId || isProviderActive(s.dedicatedProviderId, half)) continue;

          const fallbackRow = resolveFallback(scribeFallbacks, s.id, weekday, half, isProviderActive);
          // Provider-targeted rows (e.g. Reda -> Brian) render as that
          // provider's scribe above, not a generic office-support entry.
          if (fallbackRow && !fallbackRow.targetProviderId && fallbackRow.office === office) {
            autoRoomingEntries.push({
              id: `auto:${s.id}`,
              role: "ROOMING",
              staffId: s.id,
              name: s.name,
              color: s.color,
              providerId: null,
              providerName: null,
              lateMinutes: lateStaffMinutes(s.id, half),
              timing: staffTiming(s.id, half),
              auto: true,
              hardCommitment: false,
              addableByAnyone: s.addableByAnyone,
            });
          }
        }
      }

      // Default Support/rooming for this office (e.g. JB AND Mark in
      // Bethesda, Charlie AND Jenish in Germantown — more than one person
      // can share a default office), unless absent or opted out — a
      // standing duty, so it's a hard commitment (unlike the soft scribe-
      // fallback rooming above).
      const autoDefaultRoomingEntries: AssignmentCell[] = staff
        .filter(
          (s) =>
            !optedInStaffIds.has(s.id) &&
            s.defaultRoomingOffice === office &&
            !isStaffAbsent(s.id, half) &&
            !isAssignedToNonXray(s.id, half) &&
            !isOverridden(s.id, half)
        )
        .map((s) => ({
          id: `auto:${s.id}`,
          role: "ROOMING",
          staffId: s.id,
          name: s.name,
          color: s.color,
          providerId: null,
          providerName: null,
          lateMinutes: lateStaffMinutes(s.id, half),
          timing: staffTiming(s.id, half),
          auto: true,
          hardCommitment: true,
          addableByAnyone: s.addableByAnyone,
        }));

      // A staff member's own weekly template putting them at this office for
      // ROOMING or XRAY this exact weekday+half — the self-service
      // replacement for defaultRoomingOffice/defaultXrayOffice, checked only
      // for opted-in staff (see StaffScheduleSlot). Both count as a hard
      // commitment, same as the legacy standing defaults they replace.
      // Skips anyone the dedicated-scribe fallback already claimed this half
      // (see dedicatedScribeClaimedIds) — their own doctor needing a scribe
      // outranks their generic Rooming/X-ray default.
      const autoTemplateEntries: AssignmentCell[] = staff
        .filter(
          (s) =>
            optedInStaffIds.has(s.id) &&
            !isStaffAbsent(s.id, half) &&
            !isStaffAssigned(s.id, half) &&
            !isOverridden(s.id, half) &&
            !dedicatedScribeClaimedIds.has(s.id)
        )
        .flatMap((s) => {
          const slot = templateSlotFor(s.id, half);
          if (!slot || slot.office !== office || (slot.role !== "ROOMING" && slot.role !== "XRAY")) return [];
          return [
            {
              id: `auto:${s.id}`,
              role: slot.role,
              staffId: s.id,
              name: s.name,
              color: s.color,
              providerId: null,
              providerName: null,
              lateMinutes: lateStaffMinutes(s.id, half),
              timing: staffTiming(s.id, half),
              auto: true,
              hardCommitment: true,
              addableByAnyone: s.addableByAnyone,
            },
          ];
        });

      // Default x-ray tech for this office (e.g. Cindy in Bethesda), unless
      // absent or opted out — same "auto" treatment as the scribe/aid defaults.
      const defaultXrayStaff = staff.find((s) => !optedInStaffIds.has(s.id) && s.defaultXrayOffice === office);
      const autoXrayEntries: AssignmentCell[] =
        defaultXrayStaff &&
        !isStaffAbsent(defaultXrayStaff.id, half) &&
        !isStaffAssigned(defaultXrayStaff.id, half) &&
        !isOverridden(defaultXrayStaff.id, half)
          ? [
              {
                id: `auto:${defaultXrayStaff.id}`,
                role: "XRAY",
                staffId: defaultXrayStaff.id,
                name: defaultXrayStaff.name,
                color: defaultXrayStaff.color,
                providerId: null,
                providerName: null,
                lateMinutes: lateStaffMinutes(defaultXrayStaff.id, half),
                timing: staffTiming(defaultXrayStaff.id, half),
                auto: true,
                hardCommitment: true,
                addableByAnyone: defaultXrayStaff.addableByAnyone,
              },
            ]
          : [];

      // Backup-xray eligibility needs each person's EFFECTIVE default xray
      // office — the legacy field for anyone still on it, or their personal
      // template's XRAY office (if any) once opted in — so "your usual spot"
      // still resolves correctly after switching over.
      const xrayEligibilityStaff = staff.map((s) => ({
        ...s,
        defaultXrayOffice: optedInStaffIds.has(s.id) ? (templateSlotFor(s.id, half)?.role === "XRAY" ? templateSlotFor(s.id, half)!.office : null) : s.defaultXrayOffice,
      }));
      const open = isOfficeOpen(office, half);
      const allXrayEligible = open ? computeXrayEligible(office, half, xrayEligibilityStaff, isStaffAbsent, isStaffAssigned, isOverridden) : [];

      const rooming = open
        ? [
            ...officeAssignments.filter((a) => a.role === "ROOMING").map(toCell),
            ...autoRoomingEntries,
            ...autoDefaultRoomingEntries,
            ...autoTemplateEntries.filter((e) => e.role === "ROOMING"),
          ]
        : [];
      const xray = open
        ? [
            ...officeAssignments.filter((a) => a.role === "XRAY").map(toCell),
            ...autoXrayEntries,
            ...autoTemplateEntries.filter((e) => e.role === "XRAY"),
          ]
        : [];
      // A floating backup anyone can add (Lester) is only offered when this
      // office's x-ray spot is empty; with a tech already there he'd just be
      // in the way. Everyone else keeps their normal eligibility.
      const xrayEligible = xray.length > 0 ? allXrayEligible.filter((s) => !s.addableByAnyone) : allXrayEligible;
      const staffCount = providers.filter((p) => p.scribe).length + rooming.length + xray.length;

      halves[half][office] = {
        office,
        half,
        providers,
        rooming,
        xray,
        xrayEligible,
        staffCount,
      };
    }

    // Autopopulate: a scribe (Staff.kind SCRIBE) whose doctor is OUT this
    // half — an actual absence pulling them from a half they'd otherwise be
    // seeing patients, not a routine surgery or off half (the weekly plan,
    // ScribeFallback and templates already cover those) — with nothing else
    // to catch them would otherwise just sit in `unassigned` until a manager
    // manually rooms them somewhere. Instead, pick an office for them via
    // pickAutopopulateOffice (see its doc comment for the 3 rules). Freed-up
    // scribes are placed one at a time, in name order, each updating the
    // running support count before the next is decided, so two scribes freed
    // on the same half don't both pile onto the same office.
    if (weekday !== null) {
      const doctorCount: Record<Office, number> = { BETHESDA: 0, GERMANTOWN: 0 };
      const supportCount: Record<Office, number> = { BETHESDA: 0, GERMANTOWN: 0 };
      const busiestTier: Record<Office, number> = { BETHESDA: Infinity, GERMANTOWN: Infinity };
      for (const office of OFFICES) {
        doctorCount[office] = halves[half][office].providers.length;
        supportCount[office] = halves[half][office].providers.filter((p) => p.scribe).length + halves[half][office].rooming.length;
        const tiers = halves[half][office].providers.map((p) => providerBusynessTier(p.provider.name));
        if (tiers.length > 0) busiestTier[office] = Math.min(...tiers);
      }

      // "Already placed" here has to mean anywhere in the half's computed
      // result, not just the real Assignment rows isStaffAssigned checks —
      // a dedicated scribe can also carry a standing defaultRoomingOffice/
      // defaultXrayOffice duty (or, once opted in, a template row) that
      // already seated them before this block ever runs. Missing that would
      // double-place them: once via that duty, again here.
      const isPlacedThisHalf = (staffId: string) =>
        OFFICES.some((office) => {
          const slot = halves[half][office];
          return (
            slot.providers.some((p) => p.scribe?.staffId === staffId) ||
            slot.rooming.some((r) => r.staffId === staffId) ||
            slot.xray.some((x) => x.staffId === staffId)
          );
        });

      // Who this staffer is scribing for this half, per whichever system
      // they're on — their own template if opted in (SCRIBE rows only;
      // ROOMING/XRAY template rows are handled earlier, by autoTemplateEntries),
      // otherwise the legacy dedicatedProviderId.
      const scribedProviderId = (s: (typeof staff)[number]): string | null => {
        if (optedInStaffIds.has(s.id)) {
          const slot = templateSlotFor(s.id, half);
          return slot?.role === "SCRIBE" ? (slot.providerId ?? null) : null;
        }
        return s.dedicatedProviderId;
      };

      const isDoctorOut = (providerId: string) =>
        providerAbsences.some((a) => a.providerId === providerId && absenceMatches(half, a.half)) &&
        scheduleSlots.some(
          (slot) =>
            slot.providerId === providerId &&
            slot.half === half &&
            slot.office !== null &&
            (!slot.surgery || providerAutoOverrides.some((o) => o.providerId === providerId && o.half === half))
        );

      const orphanedScribes = staff
        .filter((s) => {
          if (s.kind !== "SCRIBE") return false;
          const providerId = scribedProviderId(s);
          if (!providerId || !isDoctorOut(providerId)) return false;
          if (isStaffAbsent(s.id, half) || isOverridden(s.id, half) || isPlacedThisHalf(s.id)) return false;
          // Opted-in staff have no fallback table to consult — their
          // template is the only source, and it's already a dead end here.
          if (!optedInStaffIds.has(s.id) && resolveFallback(scribeFallbacks, s.id, weekday, half, isProviderActive)) return false;
          return true;
        })
        .sort((a, b) => a.name.localeCompare(b.name));

      for (const s of orphanedScribes) {
        const destOffice = pickAutopopulateOffice({
          BETHESDA: { doctors: doctorCount.BETHESDA, support: supportCount.BETHESDA, busiestTier: busiestTier.BETHESDA },
          GERMANTOWN: { doctors: doctorCount.GERMANTOWN, support: supportCount.GERMANTOWN, busiestTier: busiestTier.GERMANTOWN },
        });
        if (!destOffice) continue;

        halves[half][destOffice].rooming.push({
          id: `auto:${s.id}`,
          role: "ROOMING",
          staffId: s.id,
          name: s.name,
          color: s.color,
          providerId: null,
          providerName: null,
          lateMinutes: lateStaffMinutes(s.id, half),
          timing: staffTiming(s.id, half),
          auto: true,
          hardCommitment: false,
          addableByAnyone: s.addableByAnyone,
        });
        halves[half][destOffice].staffCount += 1;
        supportCount[destOffice] += 1;
      }
    }

    // Who's present this half but placed nowhere — a scribe, rooming, or
    // x-ray slot at either office. committedStaffIds is the narrower "hard
    // commitment" subset (see AssignmentCell.hardCommitment) used to gate
    // manager reassignment — generic/ad-hoc rooming doesn't count.
    const placedStaffIds = new Set<string>();
    const committedStaffIds = new Set<string>();
    for (const office of OFFICES) {
      for (const p of halves[half][office].providers) {
        if (p.scribe) {
          placedStaffIds.add(p.scribe.staffId);
          committedStaffIds.add(p.scribe.staffId);
        }
      }
      for (const r of halves[half][office].rooming) {
        placedStaffIds.add(r.staffId);
        if (r.hardCommitment) committedStaffIds.add(r.staffId);
      }
      for (const x of halves[half][office].xray) {
        placedStaffIds.add(x.staffId);
        committedStaffIds.add(x.staffId);
      }
    }
    const stillPresent = (s: (typeof staff)[number]) =>
      s.usesApp && !providerNames.has(s.name) && !isStaffAbsent(s.id, half);
    unassigned[half] = staff.filter((s) => stillPresent(s) && !placedStaffIds.has(s.id)).map((s) => ({ id: s.id, name: s.name }));
    floating[half] = staff
      .filter((s) => isFloatingBackup(s) && !providerNames.has(s.name) && !isStaffAbsent(s.id, half) && !placedStaffIds.has(s.id))
      .map((s) => ({ id: s.id, name: s.name }));
    reassignable[half] = staff
      .filter((s) => stillPresent(s) && !committedStaffIds.has(s.id))
      .map((s) => ({ id: s.id, name: s.name }));
  }

  const ooo = staff
    .filter((s) => s.usesApp && !providerNames.has(s.name) && isStaffAbsent(s.id, "AM") && isStaffAbsent(s.id, "PM"))
    .map((s) => ({ id: s.id, name: s.name }))
    .sort((a, b) => a.name.localeCompare(b.name));

  const absent = {} as Record<Half, { id: string; name: string }[]>;
  for (const half of HALVES) {
    absent[half] = staff
      .filter((s) => (s.usesApp || isFloatingBackup(s)) && !providerNames.has(s.name) && isStaffAbsent(s.id, half))
      .map((s) => ({ id: s.id, name: s.name }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  return { date, weekday, halves, unassigned, reassignable, ooo, absent, floating };
}

// A floating backup (e.g. Lester): anyone can add them, and they never log
// in themselves.
function isFloatingBackup(s: { usesApp: boolean; addableByAnyone: boolean }): boolean {
  return s.addableByAnyone && !s.usesApp;
}

// Which staff are free to self-place, per half. Anyone not absent, not
// already placed ANYWHERE this half — at either office, whether by a real
// Assignment row or a computed default (dedicated scribe, default
// rooming/x-ray office, personal template) — and using the app at all is
// eligible for ROOMING/SCRIBE. Deliberately built on top of getDaySchedule's
// own placedStaffIds (via `unassigned`) instead of re-deriving "already
// placed" from just the assignments table: that narrower check used to miss
// every computed-default placement, so someone auto-rooming in Germantown
// (say) would still show up as an addable option in Bethesda too.
// X-ray techs (kind XRAY) are excluded here entirely — they only ever
// self-place via getXrayEligible, never into a non-x-ray role.
// Scribe-eligible entries are ordered by experience (SCRIBE_PRIORITY) so
// substitute pickers suggest the most experienced available scribe first.
export async function getFreeStaff(date: string): Promise<Record<Half, FreeStaffMember[]>> {
  const day = await getDaySchedule(date);
  const staff = await prisma.staff.findMany({ where: { active: true } });
  const staffById = new Map(staff.map((s) => [s.id, s]));

  const result: Record<Half, FreeStaffMember[]> = { AM: [], PM: [] };

  for (const half of HALVES) {
    for (const u of day.unassigned[half]) {
      const s = staffById.get(u.id);
      if (!s || s.kind === "XRAY") continue;

      result[half].push({
        id: s.id,
        name: s.name,
        kind: s.kind,
        canScribe: s.canScribe,
        homeOffice: (s.homeOffice as Office | null) ?? null,
        dedicatedProviderName: null,
        reason: "Available",
        addableByAnyone: s.addableByAnyone,
      });
    }

    result[half].sort((a, b) => scribeRank(a.name) - scribeRank(b.name));
  }

  return result;
}

// Who's eligible for the X-ray role at a specific office+half right now:
// backup techs whose primary is out (see computeXrayEligible). Used by the
// assignments API to validate an XRAY-role request without hardcoding kind.
export async function getXrayEligible(date: string, office: Office, half: Half): Promise<FreeStaffMember[]> {
  const day = await getDaySchedule(date);
  return day.halves[half][office].xrayEligible;
}

// Where a staff member currently sits for one half — office/role/providerId
// describe the slot shape (enough to recreate it for someone else);
// assignmentId is the real Assignment row backing it, or null if it's a
// computed default (dedicated scribe, default x-ray/rooming) with nothing to
// delete — freeing that spot instead means an AutoOverride. Used by the swap
// feature to resolve both sides of a trade live off the current schedule,
// rather than trusting a stale snapshot from whenever the request was made.
export type PositionRef = {
  office: Office;
  half: Half;
  role: Role;
  providerId: string | null;
  staffId: string;
  assignmentId: string | null;
};

export type UsualPosition = { office: Office; role: Role; providerId: string | null };

export function findStaffPosition(day: DaySchedule, half: Half, staffId: string): PositionRef | null {
  for (const office of OFFICES) {
    const slot = day.halves[half][office];
    for (const p of slot.providers) {
      if (p.scribe?.staffId === staffId) {
        return { office, half, role: "SCRIBE", providerId: p.provider.id, staffId, assignmentId: p.scribe.assignmentId };
      }
    }
    const room = slot.rooming.find((r) => r.staffId === staffId);
    if (room) {
      return { office, half, role: "ROOMING", providerId: null, staffId, assignmentId: room.id.startsWith("auto:") ? null : room.id };
    }
    const xr = slot.xray.find((x) => x.staffId === staffId);
    if (xr) {
      return { office, half, role: "XRAY", providerId: null, staffId, assignmentId: xr.id.startsWith("auto:") ? null : xr.id };
    }
  }
  return null;
}

// One half-day cell of a staff member's own week ("My Schedule"). When
// they're actually working, office/role/providerName describe it directly.
// When they're out, those same fields describe what they NORMALLY would be
// doing (as if present) so the UI can show it — but only alongside
// coveringName, the specific person actually filling that slot right now.
// If nobody has, office/role/providerName are all null (render blank) —
// there's nothing useful to show for a slot nobody stepped into.
// isProvider is set instead of role for a PA-C who logs in as staff but is
// actually scheduled as a Provider (a shadow Staff record sharing their
// name) — office describes where they're seeing patients, and scribeName
// (if any) is who's scribing for them, rather than a role placement of
// their own.
export type MyScheduleCell = {
  office: Office | null;
  role: Role | null;
  providerName: string | null;
  isOut: boolean;
  lateMinutes: number | null;
  // Custom coming-in / leaving note for this half (see lib/timing.ts).
  timing?: string | null;
  coveringName: string | null;
  isProvider: boolean;
  scribeName: string | null;
};

export type MyScheduleDay = {
  date: string;
  weekday: number;
  // Set on a closed holiday (its name): both halves blank.
  closed?: string | null;
  halves: Record<Half, MyScheduleCell>;
};

export type MyScheduleRow = {
  staffId: string;
  name: string;
  color: string;
  days: MyScheduleDay[];
};

function closedDay(date: string, weekday: number | null, holiday: string): DaySchedule {
  const halves = {} as Record<Half, Record<Office, HalfSlot>>;
  const none = {} as Record<Half, { id: string; name: string }[]>;
  for (const half of HALVES) {
    halves[half] = {} as Record<Office, HalfSlot>;
    for (const office of OFFICES) halves[half][office] = { office, half, providers: [], rooming: [], xray: [], xrayEligible: [], staffCount: 0 };
    none[half] = [];
  }
  return { date, weekday, closed: holiday, halves, unassigned: none, reassignable: none, ooo: [], absent: none, floating: none };
}

function blankCell(isOut: boolean, lateMinutes: number | null): MyScheduleCell {
  return { office: null, role: null, providerName: null, isOut, lateMinutes, coveringName: null, isProvider: false, scribeName: null };
}

// Every active app-using staff member's schedule for the Mon-Fri week
// starting `mondayStr` — what they're doing each half, or (if they're out)
// who's covering their normal slot, if anyone. Computed for everyone at once
// since it shares the same underlying day schedules regardless of whose
// view you're building (see components/MyScheduleView, which then picks out
// just the signed-in person's own row — nobody else's is ever shown).
export async function getWeekScheduleForAllStaff(mondayStr: string): Promise<MyScheduleRow[]> {
  const dates = weekDates(mondayStr);

  const [allStaff, allScheduleSlots, providerAbsences, providerAutoOverrides, providerOfficeOverrides, staffAbsences, scribeFallbacks, providers, allStaffTemplateSlots, days] =
    await Promise.all([
      prisma.staff.findMany({ where: { active: true, usesApp: true }, orderBy: { name: "asc" } }),
      prisma.providerScheduleSlot.findMany(),
      prisma.providerAbsence.findMany({ where: { date: { in: dates } } }),
      prisma.providerAutoOverride.findMany({ where: { date: { in: dates } } }),
      prisma.providerOfficeOverride.findMany({ where: { date: { in: dates } } }),
      prisma.staffAbsence.findMany({ where: { date: { in: dates } } }),
      prisma.scribeFallback.findMany(),
      prisma.provider.findMany({ where: { active: true }, select: { id: true, name: true } }),
      prisma.staffScheduleSlot.findMany(),
      Promise.all(dates.map((date) => getDaySchedule(date))),
    ]);
  const staff = allStaff.filter((s) => worksOn(s.name, dates[0]));
  const optedInStaffIds = new Set(allStaffTemplateSlots.map((t) => t.staffId));

  // A PA-C (or similar) who logs in as staff but is actually scheduled as a
  // Provider — a shadow Staff record sharing their exact name (see Staff.kind
  // doc comment). Their "my schedule" reflects their own provider slot, not
  // a role placement, since they're never staffed into one.
  const providerIdByStaffName = new Map(providers.map((p) => [p.name, p.id]));

  return staff.map((s) => ({
    staffId: s.id,
    name: s.name,
    color: s.color,
    days: dates.map((date, i) => {
      const weekday = weekdayIndex(date)!; // weekDates only ever returns Mon-Fri
      const day = days[i];
      const halves = {} as Record<Half, MyScheduleCell>;
      if (day.closed) return { date, weekday, closed: day.closed, halves: { AM: blankCell(false, null), PM: blankCell(false, null) } };

      for (const half of HALVES) {
        const isOut = staffAbsences.some((a) => a.staffId === s.id && a.date === date && staffAbsenceMatches(half, a));
        // Running late only ever describes the start of the day, so it never
        // applies to the PM half (mirrors lateStaffMinutes in getDaySchedule).
        const lateMinutes =
          half === "AM"
            ? staffAbsences.find((a) => a.staffId === s.id && a.date === date && a.half === "CUSTOM")?.lateMinutes ?? null
            : null;

        // Where are they actually placed right now, per the real computed
        // day (covers present-and-working, and also a present person who's
        // opted out of their default and self-placed somewhere else)?
        let found: { office: Office; role: Role; providerName: string | null } | null = null;
        for (const office of OFFICES) {
          const slot = day.halves[half][office];
          const scribeHit = slot.providers.find((p) => p.scribe?.staffId === s.id);
          if (scribeHit) found = { office, role: "SCRIBE", providerName: scribeHit.provider.name };
          if (slot.rooming.some((r) => r.staffId === s.id)) found = { office, role: "ROOMING", providerName: null };
          if (slot.xray.some((x) => x.staffId === s.id)) found = { office, role: "XRAY", providerName: null };
        }

        if (found) {
          halves[half] = { ...found, isOut: false, lateMinutes, coveringName: null, isProvider: false, scribeName: null };
          continue;
        }

        const shadowProviderId = providerIdByStaffName.get(s.name);
        if (shadowProviderId) {
          let providerHit: { office: Office; scribeName: string | null; lateMinutes: number | null } | null = null;
          for (const office of OFFICES) {
            const hit = day.halves[half][office].providers.find((p) => p.provider.id === shadowProviderId);
            if (hit) {
              providerHit = { office, scribeName: hit.scribe?.name ?? null, lateMinutes: hit.provider.lateMinutes };
              break;
            }
          }
          halves[half] = providerHit
            ? {
                office: providerHit.office,
                role: null,
                providerName: null,
                isOut: false,
                lateMinutes: providerHit.lateMinutes,
                coveringName: null,
                isProvider: true,
                scribeName: providerHit.scribeName,
              }
            : blankCell(false, null);
          continue;
        }

        if (!isOut) {
          halves[half] = blankCell(false, lateMinutes);
          continue;
        }

        // They're out and nowhere in the real schedule — figure out what
        // they'd normally be doing (ignoring only their own absence), then
        // check who's actually in that exact slot instead. Only SCRIBE
        // (tied to one provider) and XRAY (one default tech per office) are
        // real 1:1 slots a specific substitute can be said to fill; default
        // rooming is an uncounted shared list, so there's no single sub to
        // name there — stays blank, same as having no duty at all.
        const weekdaySlots = allScheduleSlots
          .filter((row) => row.weekday === weekday)
          .map((row) => {
            const override = providerOfficeOverrides.find((o) => o.date === date && o.providerId === row.providerId && o.half === row.half);
            return override ? { ...row, office: override.office as Office, surgery: false } : row;
          });
        const dateProviderAbsences = providerAbsences.filter((a) => a.date === date);
        const dateProviderAutoOverrides = providerAutoOverrides.filter((o) => o.date === date);
        const { isActive } = buildActivity(weekdaySlots, dateProviderAbsences, dateProviderAutoOverrides);

        let duty: { office: Office; role: Role; providerId: string | null } | null = null;

        if (optedInStaffIds.has(s.id)) {
          // Personal template is the only source once opted in — see
          // getDaySchedule for the matching logic this mirrors.
          const templateSlot = allStaffTemplateSlots.find((t) => t.staffId === s.id && t.weekday === weekday && t.half === half);
          if (templateSlot?.role === "SCRIBE" && templateSlot.providerId && isActive(templateSlot.providerId, half)) {
            const slot = weekdaySlots.find((row) => row.providerId === templateSlot.providerId && row.half === half);
            if (slot?.office) duty = { office: slot.office as Office, role: "SCRIBE", providerId: templateSlot.providerId };
          } else if (templateSlot?.role === "XRAY" && templateSlot.office) {
            duty = { office: templateSlot.office as Office, role: "XRAY", providerId: null };
          }
        } else {
          if (s.dedicatedProviderId && isActive(s.dedicatedProviderId, half)) {
            const slot = weekdaySlots.find((row) => row.providerId === s.dedicatedProviderId && row.half === half);
            if (slot?.office) duty = { office: slot.office as Office, role: "SCRIBE", providerId: s.dedicatedProviderId };
          } else {
            const fallbackRow = resolveFallback(scribeFallbacks, s.id, weekday, half, isActive);
            if (fallbackRow?.targetProviderId) {
              const slot = weekdaySlots.find((row) => row.providerId === fallbackRow.targetProviderId && row.half === half);
              if (slot?.office) duty = { office: slot.office as Office, role: "SCRIBE", providerId: fallbackRow.targetProviderId };
            }
          }
          if (!duty && s.defaultXrayOffice) {
            duty = { office: s.defaultXrayOffice as Office, role: "XRAY", providerId: null };
          }
        }

        if (!duty) {
          halves[half] = blankCell(true, lateMinutes);
          continue;
        }

        const dutySlot = day.halves[half][duty.office];
        const coveringName =
          duty.role === "SCRIBE"
            ? (dutySlot.providers.find((pc) => pc.provider.id === duty!.providerId)?.scribe?.name ?? null)
            : (dutySlot.xray[0]?.name ?? null);

        // Nobody has actually stepped into the slot — blank, per spec,
        // rather than describing a duty nobody is covering.
        halves[half] = coveringName
          ? {
              office: duty.office,
              role: duty.role,
              providerName: duty.role === "SCRIBE" ? (dutySlot.providers.find((pc) => pc.provider.id === duty!.providerId)?.provider.name ?? null) : null,
              isOut: true,
              lateMinutes,
              coveringName,
              isProvider: false,
              scribeName: null,
            }
          : blankCell(true, lateMinutes);
      }

      const customRow = staffAbsences.find((a) => a.staffId === s.id && a.date === date && a.half === "CUSTOM");
      if (customRow) {
        const leave = customRow.leaveAt ? leaveNote(customRow.leaveAt) : null;
        const leaveIn = customRow.leaveAt ? leaveHalf(customRow.leaveAt) : null;
        halves.AM.timing = [arriveNote(customRow.arriveAt, customRow.lateMinutes), leaveIn === "AM" ? leave : null].filter(Boolean).join(" · ") || null;
        halves.PM.timing = leaveIn === "PM" ? leave : null;
      }

      return { date, weekday, halves };
    }),
  }));
}

// Where someone normally is for this weekday+half, going only by the weekly
// templates and ignoring anything specific to `date` (absences, swaps,
// one-off placements). Follows the same order of precedence as getDaySchedule.
export async function getUsualPosition(staffId: string, date: string, half: Half): Promise<UsualPosition | null> {
  const weekday = weekdayIndex(date);
  if (weekday === null) return null;

  const [staff, slots, fallbacks, templateRows] = await Promise.all([
    prisma.staff.findUnique({ where: { id: staffId } }),
    prisma.providerScheduleSlot.findMany({ where: { weekday } }),
    prisma.scribeFallback.findMany({ where: { staffId, weekday } }),
    prisma.staffScheduleSlot.findMany({ where: { staffId } }),
  ]);
  if (!staff) return null;

  const { isActive, activeOffice } = buildActivity(slots, [], []);
  const scribing = (providerId: string): UsualPosition | null => {
    const office = activeOffice(providerId, half);
    return office ? { office, role: "SCRIBE", providerId } : null;
  };
  // Nobody's usually at an office with no providers that half, whatever their
  // template says (see isOfficeOpen in getDaySchedule).
  const atOffice = (office: string, role: Role): UsualPosition | null =>
    slots.some((s) => s.office === office && s.half === half && isActive(s.providerId, half)) ? { office: office as Office, role, providerId: null } : null;
  const dedicated = staff.dedicatedProviderId;

  if (templateRows.length > 0) {
    const row = templateRows.find((t) => t.weekday === weekday && t.half === half);
    if (row?.role === "SCRIBE" && row.providerId) return scribing(row.providerId);
    if (dedicated) {
      const own = scribing(dedicated);
      if (own) return own;
    }
    if ((row?.role === "ROOMING" || row?.role === "XRAY") && row.office) {
      return atOffice(row.office, row.role);
    }
    return null;
  }

  if (dedicated) {
    const own = scribing(dedicated);
    if (own) return own;
  }
  const fallback = resolveFallback(fallbacks, staffId, weekday, half, isActive);
  if (fallback?.targetProviderId) {
    const target = scribing(fallback.targetProviderId);
    if (target) return target;
  } else if (fallback) {
    return atOffice(fallback.office, "ROOMING");
  }
  if (staff.defaultXrayOffice) return atOffice(staff.defaultXrayOffice, "XRAY");
  if (staff.defaultRoomingOffice) return atOffice(staff.defaultRoomingOffice, "ROOMING");
  return null;
}
