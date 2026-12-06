import { redirect } from "next/navigation";
import { addDays, easternToday, mondayOf } from "@/lib/date";

export const dynamic = "force-dynamic";

// The week being planned: this one Monday-Thursday, next week from Friday
// on (when the suggestion goes out — see app/api/cron/suggested-week).
export default function SuggestedWeekIndex() {
  redirect(`/suggested-week/${mondayOf(addDays(easternToday(), 3))}`);
}
