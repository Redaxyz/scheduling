import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { addDays, easternHour, easternToday, formatShort, weekdayIndex } from "@/lib/date";
import { sendPush, type PushMessage } from "@/lib/push";
import { buildWeekPlan } from "@/lib/suggestedWeek";

// Friday 8am Eastern: tell the managers next week's suggested schedule is
// ready (app/suggested-week). The plan itself isn't stored — the page builds
// it fresh from live data whenever it's opened — so this is just the nudge.
// Like change-notices, vercel.json schedules this at both 12:00 and 13:00
// UTC (Fridays) so one of them is 8am Eastern either side of daylight
// saving; the other run sees the wrong hour here and skips.
const SEND_HOUR = 8;

export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.get("authorization") !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  if (easternHour() !== SEND_HOUR) {
    return NextResponse.json({ skipped: `Not ${SEND_HOUR}:00 Eastern` });
  }
  const today = easternToday();
  if (weekdayIndex(today) !== 4) {
    return NextResponse.json({ skipped: "Not Friday" });
  }

  const monday = addDays(today, 3);
  const plan = await buildWeekPlan(monday);
  const range = `${formatShort(monday)} – ${formatShort(addDays(monday, 4))}`;
  const n = plan.changes.length;
  const message: PushMessage = {
    title: "Next week's suggested schedule",
    body:
      n > 0
        ? `${n} suggested change${n === 1 ? "" : "s"} for ${range}. Tap to review and apply.`
        : `No changes suggested for ${range}: everyone's already well placed.`,
    url: `/suggested-week/${monday}`,
  };

  const managers = await prisma.staff.findMany({
    where: { active: true, isManager: true, pushSubscriptions: { some: {} } },
    include: { pushSubscriptions: true },
  });
  const results: { staff: string; sent: number; failed: number }[] = [];
  for (const person of managers) {
    const result = { staff: person.name, sent: 0, failed: 0 };
    results.push(result);
    for (const sub of person.pushSubscriptions) {
      try {
        await sendPush(sub, message);
        result.sent++;
      } catch (e) {
        result.failed++;
        const statusCode = (e as { statusCode?: number }).statusCode;
        if (statusCode === 404 || statusCode === 410) await prisma.pushSubscription.delete({ where: { id: sub.id } });
        else console.error(`Push to ${person.name} failed`, e);
      }
    }
  }

  return NextResponse.json({ monday, changes: n, results });
}
