import { OFFICES, type Office, type Role } from "./types";

// Where one person is for one half-day on the proposed-schedule grid (see
// lib/weekBoard.ts). Kept apart from that file so the grid component can use
// it without pulling in the database client.
export type BoardSpot =
  | { kind: "OUT" }
  | { kind: "FREE" }
  | { kind: "PLACED"; office: Office; role: Role; providerId: string | null };

export function sameSpot(a: BoardSpot, b: BoardSpot) {
  if (a.kind !== "PLACED" || b.kind !== "PLACED") return a.kind === b.kind;
  return a.office === b.office && a.role === b.role && (a.providerId ?? null) === (b.providerId ?? null);
}

// Shared with the planner (lib/suggestedWeek.ts) so the grid can flag an
// uneven half live, by the same measure, as people are moved around.
// How far each open office's useful rooming (capped — see officeCap in
// lib/suggestedWeek.ts) is
// from its share of the half's useful rooming, in people. Empty when fewer
// than two offices are open — with one office there's nothing to balance.
export function roomingDeviation(roomers: Record<Office, number>, load: Record<Office, number>, open: Record<Office, boolean>, cap: Record<Office, number>) {
  if (!OFFICES.every((o) => open[o])) return null;
  const useful = {} as Record<Office, number>;
  for (const o of OFFICES) useful[o] = Math.min(roomers[o], cap[o]);
  const total = useful.BETHESDA + useful.GERMANTOWN;
  const dev = {} as Record<Office, number>;
  for (const o of OFFICES) dev[o] = useful[o] - total * load[o];
  return dev;
}
