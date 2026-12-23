import Link from "next/link";
import { redirect } from "next/navigation";
import { getStaffWeekCalendar } from "@/lib/calendar";
import { addDays, effectiveMonday, formatShort, mondayOf, weekDates } from "@/lib/date";
import { getWorkingHolidays } from "@/lib/workingHolidays";
import StaffCalendarGrid, { StaffLegend } from "@/components/StaffCalendarGrid";
import CalendarWhoToggle from "@/components/CalendarWhoToggle";
import CalendarNavLinks from "@/components/CalendarNavLinks";
import MobileDateBar from "@/components/MobileDateBar";
import ArrowKeyNav from "@/components/ArrowKeyNav";
import SuggestedWeekLink from "@/components/SuggestedWeekLink";

// Reads live assignment/absence data on every load — see the note on
// app/schedule/[date]/page.tsx.
export const dynamic = "force-dynamic";

export default async function CalendarStaffWeekPage({ params }: { params: Promise<{ monday: string }> }) {
  const { monday: mondayParam } = await params;

  if (!/^\d{4}-\d{2}-\d{2}$/.test(mondayParam)) {
    return <p className="text-red-600">Invalid date: {mondayParam}</p>;
  }

  const monday = mondayOf(mondayParam);
  if (monday !== mondayParam) {
    redirect(`/calendar/staff/week/${monday}`);
  }

  const dates = weekDates(monday);
  const [rows, workingHolidays] = await Promise.all([getStaffWeekCalendar(monday), getWorkingHolidays(dates)]);
  const isThisWeek = monday === effectiveMonday();

  return (
    <div className="relative left-1/2 w-bleed -translate-x-1/2">
      <div className="mx-auto max-w-[1600px] space-y-1.5 px-4 sm:px-8">
        <MobileDateBar
          label={`${formatShort(dates[0])} – ${formatShort(dates[dates.length - 1])}`}
          value={monday}
          basePath="/calendar/staff/week/"
          snap="week"
          prevHref={`/calendar/staff/week/${addDays(monday, -7)}`}
          nextHref={`/calendar/staff/week/${addDays(monday, 7)}`}
          prevLabel="Previous week"
          nextLabel="Next week"
        />
        <ArrowKeyNav prevHref={`/calendar/staff/week/${addDays(monday, -7)}`} nextHref={`/calendar/staff/week/${addDays(monday, 7)}`} />
        <div className="flex items-center justify-between gap-x-3">
          <h1 className="flex min-w-0 flex-wrap items-baseline gap-x-2 text-base font-extrabold tracking-tight">
            {/* On a phone the date bar above the dock already shows this. */}
            <span className="phone:sr-only">
              {formatShort(dates[0])} – {formatShort(dates[dates.length - 1])}
            </span>
            {!isThisWeek && (
              <Link href={`/calendar/staff/week/${effectiveMonday()}`} className="accent-text text-xs font-bold hover:underline">
                Jump to this week
              </Link>
            )}
            <SuggestedWeekLink monday={monday} />
          </h1>
          <div className="flex shrink-0 items-center gap-2 phone:order-first unfolded:order-first">
            <CalendarWhoToggle who="staff" anchorDate={monday} staffView="week" />
            <CalendarNavLinks
              prevHref={`/calendar/staff/week/${addDays(monday, -7)}`}
              nextHref={`/calendar/staff/week/${addDays(monday, 7)}`}
              prevLabel="Previous week"
              nextLabel="Next week"
            />
          </div>
        </div>

        <StaffLegend />

        <StaffCalendarGrid dates={dates} rows={rows} dense={false} workingHolidays={[...workingHolidays]} />
      </div>
    </div>
  );
}
