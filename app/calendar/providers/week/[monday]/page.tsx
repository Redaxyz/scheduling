import Link from "next/link";
import { redirect } from "next/navigation";
import { getProviderWeekCalendar } from "@/lib/calendar";
import { addDays, effectiveMonday, formatShort, mondayOf, weekDates } from "@/lib/date";
import { getWorkingHolidays } from "@/lib/workingHolidays";
import ProviderCalendarGrid, { ProviderLegend } from "@/components/ProviderCalendarGrid";
import CalendarWhoToggle from "@/components/CalendarWhoToggle";
import CalendarNavLinks from "@/components/CalendarNavLinks";
import MobileDateBar from "@/components/MobileDateBar";
import ArrowKeyNav from "@/components/ArrowKeyNav";

// Reads live assignment/absence data on every load — see the note on
// app/schedule/[date]/page.tsx.
export const dynamic = "force-dynamic";

export default async function CalendarProvidersWeekPage({ params }: { params: Promise<{ monday: string }> }) {
  const { monday: mondayParam } = await params;

  if (!/^\d{4}-\d{2}-\d{2}$/.test(mondayParam)) {
    return <p className="text-red-600">Invalid date: {mondayParam}</p>;
  }

  const monday = mondayOf(mondayParam);
  if (monday !== mondayParam) {
    redirect(`/calendar/providers/week/${monday}`);
  }

  const dates = weekDates(monday);
  const [rows, workingHolidays] = await Promise.all([getProviderWeekCalendar(monday), getWorkingHolidays(dates)]);
  const isThisWeek = monday === effectiveMonday();

  return (
    <div className="relative left-1/2 w-bleed -translate-x-1/2">
      <div className="mx-auto max-w-[1600px] space-y-1.5 px-4 sm:px-8">
        <MobileDateBar
          label={`${formatShort(dates[0])} – ${formatShort(dates[dates.length - 1])}`}
          value={monday}
          basePath="/calendar/providers/week/"
          snap="week"
          prevHref={`/calendar/providers/week/${addDays(monday, -7)}`}
          nextHref={`/calendar/providers/week/${addDays(monday, 7)}`}
          prevLabel="Previous week"
          nextLabel="Next week"
        />
        <ArrowKeyNav prevHref={`/calendar/providers/week/${addDays(monday, -7)}`} nextHref={`/calendar/providers/week/${addDays(monday, 7)}`} />
        <div className="flex items-center justify-between gap-x-3">
          <h1 className="flex min-w-0 flex-wrap items-baseline gap-x-2 text-base font-extrabold tracking-tight">
            {/* On a phone the date bar above the dock already shows this. */}
            <span className="phone:sr-only">
              {formatShort(dates[0])} – {formatShort(dates[dates.length - 1])}
            </span>
            {!isThisWeek && (
              <Link href={`/calendar/providers/week/${effectiveMonday()}`} className="accent-text text-xs font-bold hover:underline">
                Jump to this week
              </Link>
            )}
            <Link href="/templates" className="text-xs font-bold opacity-50 hover:opacity-100">
              Edit weekly templates →
            </Link>
          </h1>
          <div className="flex shrink-0 items-center gap-2 phone:order-first unfolded:order-first">
            <CalendarWhoToggle who="providers" anchorDate={monday} providersView="week" />
            <CalendarNavLinks
              prevHref={`/calendar/providers/week/${addDays(monday, -7)}`}
              nextHref={`/calendar/providers/week/${addDays(monday, 7)}`}
              prevLabel="Previous week"
              nextLabel="Next week"
            />
          </div>
        </div>

        <ProviderLegend />

        <ProviderCalendarGrid dates={dates} rows={rows} dense={false} workingHolidays={[...workingHolidays]} />
      </div>
    </div>
  );
}
