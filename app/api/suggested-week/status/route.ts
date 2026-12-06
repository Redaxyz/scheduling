import { NextRequest, NextResponse } from "next/server";
import { mondayOf } from "@/lib/date";
import { getProviderChanges, providerChangeKey } from "@/lib/suggestedWeek";

// What Home checks for a manager (components/ProposedWeekButton.tsx): the
// planned week's doctor changes, as keys it can compare with what that
// manager has already seen.
export async function GET(req: NextRequest) {
  const monday = req.nextUrl.searchParams.get("monday") ?? "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(monday) || mondayOf(monday) !== monday) {
    return NextResponse.json({ error: "Invalid week" }, { status: 400 });
  }
  const { changes, templateKey } = await getProviderChanges(monday);
  return NextResponse.json({
    monday,
    changes: changes.map((c) => ({ key: providerChangeKey(c), ...c })),
    templateKey,
  });
}
