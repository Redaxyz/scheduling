import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { weekdayIndex } from "@/lib/date";
import { OFFICES, type Half, type Office } from "@/lib/types";

// Tolerates a database without the table yet (nothing to clear then).
async function clearOfficeOverride(providerId: string, date: string, half: Half) {
  await prisma.providerOfficeOverride.deleteMany({ where: { providerId, date, half } }).catch(() => undefined);
}

function otherHalf(half: Half): Half {
  return half === "AM" ? "PM" : "AM";
}

type Status = "PRESENT" | "ABSENT" | "SURGERY" | Office;

// Click-to-cycle for the provider calendar grid (Bethesda -> Germantown ->
// surgery -> absent), aware of the weekly template default (see
// ProviderScheduleSlot.surgery): PRESENT means "as the template has them",
// and setting it when the template defaults this weekday+half to surgery
// creates a ProviderAutoOverride for just this date instead of merely
// clearing an absence row that may not even exist, since without one the
// default would just re-apply. BETHESDA/GERMANTOWN put them in clinic at
// that office: the template's own office is the same as PRESENT; any other
// (their other office, or a half they're usually in surgery or off) is a
// one-off ProviderOfficeOverride.
function validateBody(body: unknown): { providerId: string; date: string; half: Half; status: Status } | { error: string } {
  const { providerId, date, half, status } = (body ?? {}) as Record<string, unknown>;
  if (typeof providerId !== "string" || !providerId) return { error: "Missing providerId" };
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return { error: "Invalid date" };
  if (half !== "AM" && half !== "PM") return { error: "half must be AM or PM" };
  if (status !== "PRESENT" && status !== "ABSENT" && status !== "SURGERY" && !OFFICES.includes(status as Office)) return { error: "Invalid status" };
  return { providerId, date, half, status: status as Status };
}

export async function POST(req: NextRequest) {
  const parsed = validateBody(await req.json().catch(() => null));
  if ("error" in parsed) return NextResponse.json({ error: parsed.error }, { status: 400 });
  const { providerId, date, half } = parsed;

  const provider = await prisma.provider.findUnique({ where: { id: providerId } });
  if (!provider) return NextResponse.json({ error: "Unknown provider" }, { status: 400 });

  const weekday = weekdayIndex(date);
  const templateSlot =
    weekday === null
      ? null
      : await prisma.providerScheduleSlot.findUnique({ where: { providerId_weekday_half: { providerId, weekday, half } } });
  const defaultsToSurgery = templateSlot?.surgery ?? false;
  // Their usual office for this half is just "as the template has them".
  const status: Status = parsed.status === templateSlot?.office && !defaultsToSurgery ? "PRESENT" : parsed.status;
  const isOffice = OFFICES.includes(status as Office);

  const existingAbsences = await prisma.providerAbsence.findMany({ where: { providerId, date, half: { in: ["ALL", half] } } });
  const allRow = existingAbsences.find((a) => a.half === "ALL");
  const thisRow = existingAbsences.find((a) => a.half === half);

  if (status === "PRESENT" || isOffice) {
    if (allRow) {
      // Shrink the whole-day row down to just the half that's still out.
      await prisma.providerAbsence.update({ where: { id: allRow.id }, data: { half: otherHalf(half) } });
    } else if (thisRow) {
      await prisma.providerAbsence.delete({ where: { id: thisRow.id } });
    }
    if (isOffice) {
      await prisma.providerAutoOverride.deleteMany({ where: { providerId, date, half } });
      try {
        await prisma.providerOfficeOverride.upsert({
          where: { providerId_date_half: { providerId, date, half } },
          update: { office: status },
          create: { providerId, date, half, office: status },
        });
      } catch {
        return NextResponse.json(
          { error: "Moving a doctor to another office needs a database update first (the ProviderOfficeOverride migration)." },
          { status: 503 }
        );
      }
      return NextResponse.json({ ok: true }, { status: 201 });
    }
    await clearOfficeOverride(providerId, date, half);
    if (defaultsToSurgery) {
      await prisma.providerAutoOverride.upsert({
        where: { providerId_date_half: { providerId, date, half } },
        update: {},
        create: { providerId, date, half },
      });
    } else {
      await prisma.providerAutoOverride.deleteMany({ where: { providerId, date, half } });
    }
  } else {
    const surgery = status === "SURGERY";
    if (allRow) {
      if (allRow.surgery !== surgery) {
        // The other half needs to keep the ALL row's current status, so
        // split it off into its own row before this half moves to a
        // different one.
        await prisma.$transaction([
          prisma.providerAbsence.update({ where: { id: allRow.id }, data: { half: otherHalf(half) } }),
          prisma.providerAbsence.create({ data: { providerId, date, half, surgery } }),
        ]);
      }
    } else if (thisRow) {
      if (thisRow.surgery !== surgery) {
        await prisma.providerAbsence.update({ where: { id: thisRow.id }, data: { surgery } });
      }
    } else {
      await prisma.providerAbsence.create({ data: { providerId, date, half, surgery } });
    }
    // An explicit row now governs this half, so any leftover override
    // (from a previous present-toggle or office move) would be redundant.
    await prisma.providerAutoOverride.deleteMany({ where: { providerId, date, half } });
    await clearOfficeOverride(providerId, date, half);
  }

  return NextResponse.json({ ok: true }, { status: 201 });
}
