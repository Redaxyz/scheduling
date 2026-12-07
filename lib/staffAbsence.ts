import { prisma } from "./prisma";
import type { Half } from "./types";

// Sets one half of one day out or back in for a staffer without touching the
// other half or any coming-in/leaving note. A whole-day ("ALL") row is split
// on the fly when only one of its halves is being cleared. Shared by the
// staff calendar's click-to-toggle and the proposed-schedule grid's Out
// column.
export async function setStaffHalfOut(staffId: string, date: string, half: Half, out: boolean) {
  const other: Half = half === "AM" ? "PM" : "AM";
  const rows = await prisma.staffAbsence.findMany({ where: { staffId, date, half: { in: ["ALL", half] } } });
  const allRow = rows.find((r) => r.half === "ALL");
  const halfRow = rows.find((r) => r.half === half);

  if (out) {
    if (!allRow && !halfRow) await prisma.staffAbsence.create({ data: { staffId, date, half } });
    return;
  }
  if (allRow) {
    const otherRow = await prisma.staffAbsence.findFirst({ where: { staffId, date, half: other } });
    if (otherRow) await prisma.staffAbsence.delete({ where: { id: allRow.id } });
    else await prisma.staffAbsence.update({ where: { id: allRow.id }, data: { half: other } });
  }
  if (halfRow) await prisma.staffAbsence.delete({ where: { id: halfRow.id } });
}
