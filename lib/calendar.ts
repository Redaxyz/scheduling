import { prisma } from "./prisma";
import { worksOn } from "./staffDates";
import { monthWeekdays, weekDates, weekdayIndex } from "./date";
import { HALVES, type Half, type Office } from "./types";

// Per half-day: an explicit ProviderAbsence row (SURGERY if flagged, else
// ABSENT) always wins; failing that, the provider's own template defaults
// to surgery this weekday+half (see ProviderScheduleSlot.surgery) unless a
// ProviderAutoOverride opts this specific date back to present; otherwise
// PRESENT. late is independent of AM/PM — a CUSTOM row is a running-late
// note for the whole day, not tied to one half, so it's on both.
export type ProviderHalfStatus = "PRESENT" | "ABSENT" | "SURGERY";

export type ProviderHalfCell = {
  status: ProviderHalfStatus;
  // true when this half's status comes from the template default rather
  // than an explicit absence row for this exact date — so the UI can hint
  // that toggling it creates a one-off exception instead of editing history.
  fromTemplate: boolean;
  // true when a one-off ProviderOfficeOverride puts this provider at a
  // different office than their weekly template for this date+half.
  fromOverride: boolean;
  // Which office the weekly template has this provider at for this
  // weekday+half, regardless of today's actual present/absent/surgery
  // status — shown as a small B/G letter in the UI. Null when the template
  // doesn't put them at either office that half. With an override, this is
  // the override's office instead.
  office: Office | null;
  // The provider's usual spot for this weekday+half from the weekly template,
  // ignoring today's absence/override: the office they're normally at, and
  // whether the template defaults that half to surgery. The grid's click
  // cycle goes from Out straight back to this.
  templateOffice: Office | null;
  templateSurgery: boolean;
};

export type ProviderCalendarRow = {
  providerId: string;
  name: string;
  initials: string;
  days: Record<string, Record<Half, ProviderHalfCell>>;
};

async function getProviderCalendarForDates(dates: string[]): Promise<ProviderCalendarRow[]> {
  const [providers, absences, overrides, officeOverrides, templateSlots] = await Promise.all([
    prisma.provider.findMany({ where: { active: true }, orderBy: { name: "asc" } }),
    prisma.providerAbsence.findMany({ where: { date: { in: dates } } }),
    prisma.providerAutoOverride.findMany({ where: { date: { in: dates } } }),
    prisma.providerOfficeOverride.findMany({ where: { date: { in: dates } } }),
    prisma.providerScheduleSlot.findMany(),
  ]);

  return providers.map((p) => {
    const days = {} as Record<string, Record<Half, ProviderHalfCell>>;
    for (const date of dates) {
      const weekday = weekdayIndex(date);
      const rows = absences.filter((a) => a.providerId === p.id && a.date === date);
      const halves = {} as Record<Half, ProviderHalfCell>;
      for (const half of HALVES) {
        const slot = weekday === null ? undefined : templateSlots.find((s) => s.providerId === p.id && s.weekday === weekday && s.half === half);
        const office = (slot?.office as Office | null) ?? null;
        const override = officeOverrides.find((o) => o.providerId === p.id && o.date === date && o.half === half);
        const usual = { templateOffice: office, templateSurgery: Boolean(slot?.surgery) };

        const matching = rows.filter((a) => a.half === "ALL" || a.half === half);
        if (matching.length > 0) {
          halves[half] = { status: matching.some((a) => a.surgery) ? "SURGERY" : "ABSENT", fromTemplate: false, fromOverride: false, office, ...usual };
          continue;
        }
        // An explicit one-off office wins over the template (and over a
        // template surgery default) for this date+half.
        if (override) {
          halves[half] = { status: "PRESENT", fromTemplate: false, fromOverride: true, office: override.office as Office, ...usual };
          continue;
        }
        const overridden = overrides.some((o) => o.providerId === p.id && o.date === date && o.half === half);
        const defaultsToSurgery = !overridden && Boolean(slot?.surgery);
        halves[half] = { status: defaultsToSurgery ? "SURGERY" : "PRESENT", fromTemplate: defaultsToSurgery, fromOverride: false, office, ...usual };
      }
      days[date] = halves;
    }
    return { providerId: p.id, name: p.name, initials: p.initials, days };
  });
}

export function getProviderMonthCalendar(firstOfMonthStr: string): Promise<ProviderCalendarRow[]> {
  return getProviderCalendarForDates(monthWeekdays(firstOfMonthStr));
}

export function getProviderWeekCalendar(mondayStr: string): Promise<ProviderCalendarRow[]> {
  return getProviderCalendarForDates(weekDates(mondayStr));
}

// PRESENT = no absence at all that day. ABSENT = out the whole day (an ALL
// row, or separate AM+PM rows covering both halves). PARTIAL = out for only
// one half, or just a CUSTOM running-late note (not a real absence, but
// still worth flagging).
export type StaffDayStatus = "PRESENT" | "ABSENT" | "PARTIAL";

export type StaffDayCell = {
  status: StaffDayStatus;
  // Set only when a CUSTOM running-late row exists for the day — the cell
  // shows this as its own text (e.g. "30m"/"1h") instead of just a plain
  // color, so a tardy's actual length doesn't need a hover to see.
  lateMinutes: number | null;
  // Whether each half specifically is out (a whole-day absence sets both).
  amOut: boolean;
  pmOut: boolean;
  // Custom coming-in / leaving times ("HH:MM") from a CUSTOM row, if any.
  arriveAt: string | null;
  leaveAt: string | null;
  // Past their last day (see lib/staffDates.ts): drawn as an empty cell.
  gone: boolean;
};

export type StaffCalendarRow = {
  staffId: string;
  name: string;
  color: string;
  days: Record<string, StaffDayCell>;
};

async function getStaffCalendarForDates(dates: string[]): Promise<StaffCalendarRow[]> {
  const [allStaff, absences, providers] = await Promise.all([
    prisma.staff.findMany({ where: { active: true, usesApp: true }, orderBy: { name: "asc" } }),
    prisma.staffAbsence.findMany({ where: { date: { in: dates } } }),
    prisma.provider.findMany({ where: { active: true }, select: { name: true } }),
  ]);
  // A PA-C who logs in as staff is just a shadow Staff record sharing their
  // Provider's exact name — they're already on the Providers calendar, so
  // listing them here too would just be a duplicate row.
  const providerNames = new Set(providers.map((p) => p.name));
  const staff = allStaff.filter((s) => !providerNames.has(s.name) && worksOn(s.name, dates[0]));

  return staff.map((s) => {
    const days = {} as Record<string, StaffDayCell>;
    for (const date of dates) {
      const rows = absences.filter((a) => a.staffId === s.id && a.date === date);
      const hasAM = rows.some((a) => a.half === "ALL" || a.half === "AM");
      const hasPM = rows.some((a) => a.half === "ALL" || a.half === "PM");
      const customRow = rows.find((a) => a.half === "CUSTOM");
      const status: StaffDayStatus = hasAM && hasPM ? "ABSENT" : hasAM || hasPM || customRow ? "PARTIAL" : "PRESENT";
      days[date] = {
        status,
        lateMinutes: customRow?.lateMinutes ?? null,
        amOut: hasAM,
        pmOut: hasPM,
        arriveAt: customRow?.arriveAt ?? null,
        leaveAt: customRow?.leaveAt ?? null,
        gone: !worksOn(s.name, date),
      };
    }
    return { staffId: s.id, name: s.name, color: s.color, days };
  });
}

export function getStaffMonthCalendar(firstOfMonthStr: string): Promise<StaffCalendarRow[]> {
  return getStaffCalendarForDates(monthWeekdays(firstOfMonthStr));
}

export function getStaffWeekCalendar(mondayStr: string): Promise<StaffCalendarRow[]> {
  return getStaffCalendarForDates(weekDates(mondayStr));
}
