import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { mondayOf } from "@/lib/date";
import { applyWeekPlan } from "@/lib/suggestedWeek";

// Applies a manager's picks from the suggested week (app/suggested-week) —
// `keys` are planChangeKey values, or omitted for every suggested change.
export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  const { monday, keys, actorId } = body ?? {};

  if (typeof monday !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(monday) || mondayOf(monday) !== monday) {
    return NextResponse.json({ error: "Invalid week" }, { status: 400 });
  }
  if (keys !== undefined && (!Array.isArray(keys) || keys.some((k) => typeof k !== "string"))) {
    return NextResponse.json({ error: "Invalid selection" }, { status: 400 });
  }
  const actor = typeof actorId === "string" ? await prisma.staff.findUnique({ where: { id: actorId } }) : null;
  if (!actor?.isManager) {
    return NextResponse.json({ error: "Only a manager can apply the suggested schedule." }, { status: 403 });
  }

  return NextResponse.json(await applyWeekPlan(monday, keys ?? null));
}
