import { redirect } from "next/navigation";
import { mondayOf } from "@/lib/date";
import { buildWeekPlan } from "@/lib/suggestedWeek";
import SuggestedWeekView from "@/components/SuggestedWeekView";

// Built from live provider/staff absences on every load — see the note on
// app/schedule/[date]/page.tsx.
export const dynamic = "force-dynamic";

export default async function SuggestedWeekPage({ params }: { params: Promise<{ monday: string }> }) {
  const { monday: mondayParam } = await params;

  if (!/^\d{4}-\d{2}-\d{2}$/.test(mondayParam)) {
    return <p className="text-red-600">Invalid date: {mondayParam}</p>;
  }
  const monday = mondayOf(mondayParam);
  if (monday !== mondayParam) {
    redirect(`/suggested-week/${monday}`);
  }

  return <SuggestedWeekView plan={await buildWeekPlan(monday)} />;
}
