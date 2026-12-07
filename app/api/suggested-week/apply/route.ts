import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { mondayOf } from "@/lib/date";
import { applyWeekBoard, parseSpot, type BoardMove } from "@/lib/weekBoard";

// Applies a manager's proposed-schedule grid (app/suggested-week): `moves`
// is every half-day spot that differs from the live schedule as the page
// loaded it, each with where the person was then (`from`) and where the
// grid puts them (`to`).
export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  const { monday, moves, actorId } = body ?? {};

  if (typeof monday !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(monday) || mondayOf(monday) !== monday) {
    return NextResponse.json({ error: "Invalid week" }, { status: 400 });
  }
  if (!Array.isArray(moves) || moves.length > 1000) {
    return NextResponse.json({ error: "Invalid changes" }, { status: 400 });
  }
  const parsed: BoardMove[] = [];
  for (const m of moves) {
    const from = parseSpot(m?.from);
    const to = parseSpot(m?.to);
    if (!from || !to || typeof m.date !== "string" || (m.half !== "AM" && m.half !== "PM") || typeof m.staffId !== "string") {
      return NextResponse.json({ error: "Invalid changes" }, { status: 400 });
    }
    parsed.push({ date: m.date, half: m.half, staffId: m.staffId, from, to });
  }

  const actor = typeof actorId === "string" ? await prisma.staff.findUnique({ where: { id: actorId } }) : null;
  if (!actor?.isManager) {
    return NextResponse.json({ error: "Only a manager can apply the proposed schedule." }, { status: 403 });
  }
  const staffIds = [...new Set(parsed.map((m) => m.staffId))];
  const known = await prisma.staff.count({ where: { id: { in: staffIds }, active: true } });
  if (known !== staffIds.length) {
    return NextResponse.json({ error: "Unknown staff member" }, { status: 400 });
  }

  return NextResponse.json(await applyWeekBoard(monday, parsed));
}
