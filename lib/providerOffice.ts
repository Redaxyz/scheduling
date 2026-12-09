import { prisma } from "./prisma";

// One-off "seeing patients at this office" days for providers (see
// ProviderOfficeOverride): a doctor at their other office for a morning, or
// in clinic on a half they'd usually be in surgery or off.

export type OfficeOverrideRow = { providerId: string; date: string; half: string; office: string };

// Read so that a database still missing the table (the migration not yet
// applied) just means "no overrides" instead of taking every page down.
export async function findOfficeOverrides(dates: string[]): Promise<OfficeOverrideRow[]> {
  try {
    return await prisma.providerOfficeOverride.findMany({ where: { date: { in: dates } } });
  } catch {
    return [];
  }
}

// A weekday's template slots as they actually stand on `date`: each
// override replaces that provider's slot for its half (or adds one where
// the template has nothing) with an ordinary in-clinic slot at the
// override's office. Everything that reads the template — open offices,
// scribes, the planner — then just follows it.
export function withOfficeOverrides<T extends { providerId: string; half: string; office: string | null; surgery: boolean }>(
  slots: T[],
  overrides: OfficeOverrideRow[],
  date: string,
  makeSlot: (o: OfficeOverrideRow) => T
): T[] {
  const todays = overrides.filter((o) => o.date === date);
  if (todays.length === 0) return slots;
  const replaced = (s: T) => todays.some((o) => o.providerId === s.providerId && o.half === s.half);
  return [...slots.filter((s) => !replaced(s)), ...todays.map(makeSlot)];
}
