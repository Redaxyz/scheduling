import type { Office, Role } from "./types";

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
