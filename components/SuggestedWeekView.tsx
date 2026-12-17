"use client";

import { useRouter } from "next/navigation";
import { createPortal } from "react-dom";
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, useTransition, type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { useWhoAmI } from "@/lib/whoami";
import { addDays, formatDayShort, formatShort } from "@/lib/date";
import { HALVES, OFFICES, OFFICE_LABELS, type Half, type Office } from "@/lib/types";
import { OFFICE_COLOR, OFFICE_INK } from "@/lib/colors";
import { doctorColor, staffPill } from "@/lib/homeColors";
import { roomingDeviation, sameSpot, type BoardSpot } from "@/lib/boardSpot";
import type { BoardDay, BoardPerson, WeekBoard } from "@/lib/weekBoard";
import { CHANGE_NOTICE_KEY, type ChangeNotice } from "./ProposedWeekButton";
import MobileDateBar from "./MobileDateBar";

// The proposed schedule as one grid: a row per weekday half (10 in all) and
// a column each for Out, Bethesda, Germantown and Unassigned. It opens on
// the planner's suggestion; people are dragged (or tapped, then tapped
// into place, on a touch screen) between cells, rows included, and
// "Apply" writes every spot that differs from the live schedule (see
// lib/weekBoard.ts).
//
// Dragging is done by hand with pointer events rather than the browser's
// own drag-and-drop, so the pill itself lifts and follows the pointer (on
// touch screens too), then glides into wherever it lands; anyone else the
// move shifts (a scribe swapped out, a list closing up) glides too.

type Dragging = { who: Picked; person: BoardPerson; w: number; x: number; y: number };
type ZoneHit = { id: string; date: string; half: Half; spot: BoardSpot };

// A doctor with nobody scribing: the whole line striped amber and white.
const NO_SCRIBE_STRIPES: CSSProperties = {
  backgroundImage: "repeating-linear-gradient(135deg, rgba(245, 158, 11, 0.32) 0 6px, rgba(255, 255, 255, 0.85) 6px 12px)",
};

const ROW_TINT: Record<Half, string> = { AM: "bg-amber-100/50", PM: "bg-indigo-100/60" };
// X-ray sits in a deeper shade of the row's tint so it doesn't read as more
// rooming.
const XRAY_TINT: Record<Half, string> = { AM: "bg-amber-200/45", PM: "bg-indigo-200/55" };
// The line on an office's left edge: a heavy one between Bethesda and
// Germantown.
const officeEdge = (office: Office) => (office === "GERMANTOWN" ? "border-l-[3px] border-l-slate-600" : "border-l border-l-slate-300");
const HALF_BADGE: Record<Half, string> = { AM: "bg-amber-200 text-amber-900", PM: "bg-indigo-200 text-indigo-900" };
// Outlines on anyone not where the live schedule has them: the planner's
// suggestion, or a move the manager made herself.
const PLAN_OUTLINE = "outline-amber-500";
const MINE_OUTLINE = "outline-violet-600";

// Each office's staples wear its color: white pills for Bethesda's, black
// for Germantown's. A scribe wears their own doctor's color, as on Home
// (lib/homeColors.ts), wherever they are, matching the doctor's name color
// beside them when they're with their usual doctor. Everyone else keeps
// their own color.
function pillLook(person: BoardPerson): { className: string; style: CSSProperties } {
  if (person.staple === "BETHESDA") return { className: "text-slate-800 ring-1 ring-inset ring-slate-300", style: { background: "#ffffff" } };
  if (person.staple === "GERMANTOWN") return { className: "text-white", style: { background: "#111111" } };
  const home = staffPill(person.name, false);
  if (home) return { className: home.textClassName, style: { background: home.color } };
  return { className: "text-slate-700", style: { background: person.color } };
}

const NAV_BTN = "flex h-7 w-7 shrink-0 items-center justify-center rounded-full border-2 border-slate-300 text-sm font-extrabold leading-none hover:bg-slate-200/60";

const chipKey = (date: string, half: Half, staffId: string) => `${date}|${half}|${staffId}`;

function zoneAt(x: number, y: number): ZoneHit | null {
  const el = document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-zone]");
  if (!el) return null;
  const { zone, zoneDate, zoneHalf, zoneSpot } = el.dataset;
  return { id: zone!, date: zoneDate!, half: zoneHalf as Half, spot: JSON.parse(zoneSpot!) as BoardSpot };
}

const chipEl = (key: string) => document.querySelector<HTMLElement>(`[data-chip="${CSS.escape(key)}"]`);

// Where every chip in these rows is on screen right now, to animate from.
function snapshotRows(rows: string[]) {
  const m = new Map<string, DOMRect>();
  document.querySelectorAll<HTMLElement>("[data-chip]").forEach((el) => {
    const k = el.dataset.chip!;
    if (rows.some((r) => k.startsWith(`${r}|`))) m.set(k, el.getBoundingClientRect());
  });
  return m;
}

type RowKey = string; // `${date}|${half}`
type Grid = Record<RowKey, Record<string, BoardSpot>>;
type Picked = { date: string; half: Half; staffId: string };

const rowKey = (date: string, half: Half): RowKey => `${date}|${half}`;
const HALF_SHORT: Record<Half, string> = { AM: "AM", PM: "PM" };

// Mid-day drives across the week's open days: anyone at one office in the
// morning and the other in the afternoon, a scribe following their doctor
// across included.
function middayDrives(days: BoardDay[], spots: (day: BoardDay, half: Half) => Record<string, BoardSpot> | undefined): number {
  let n = 0;
  for (const day of days) {
    if (!day.halves || day.locked) continue;
    const am = spots(day, "AM");
    const pm = spots(day, "PM");
    if (!am || !pm) continue;
    for (const [id, a] of Object.entries(am)) {
      const p = pm[id];
      if (a.kind === "PLACED" && p?.kind === "PLACED" && a.office !== p.office) n++;
    }
  }
  return n;
}

function initialGrid(board: WeekBoard, from: "proposed" | "current"): Grid {
  const grid: Grid = {};
  for (const day of board.days) {
    if (!day.halves) continue;
    for (const half of HALVES) grid[rowKey(day.date, half)] = { ...day.halves[half][from] };
  }
  return grid;
}

function describeSpot(spot: BoardSpot, providerName: (id: string | null) => string): string {
  if (spot.kind === "OUT") return "out";
  if (spot.kind === "FREE") return "unassigned";
  if (spot.role === "SCRIBE") return `${OFFICE_LABELS[spot.office]}, scribing for ${providerName(spot.providerId)}`;
  if (spot.role === "XRAY") return `${OFFICE_LABELS[spot.office]}, x-ray`;
  return `${OFFICE_LABELS[spot.office]}, rooming`;
}

export default function SuggestedWeekView({ board }: { board: WeekBoard }) {
  const router = useRouter();
  const [refreshing, startTransition] = useTransition();
  const { current, ready } = useWhoAmI();
  const [grid, setGrid] = useState<Grid>(() => initialGrid(board, "proposed"));
  const [picked, setPicked] = useState<Picked | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [notice, setNotice] = useState<ChangeNotice | null>(null);
  const [dragging, setDragging] = useState<Dragging | null>(null);
  // Where the tapped pill sits, for the card under it saying where they are
  // on the live schedule, where they'd go, and why.
  const [pickedRect, setPickedRect] = useState<DOMRect | null>(null);
  const ghostRef = useRef<HTMLDivElement>(null);
  const suppressClick = useRef(false);
  // Chip -> where it was on screen before the last move; animated from on
  // the next layout. flipTick re-runs it when the grid itself didn't change
  // (a drop that went nowhere, sliding the pill back home).
  const flipFrom = useRef<Map<string, DOMRect> | null>(null);
  const [flipTick, setFlipTick] = useState(0);
  // The latest place(), for a drag's pointerup listener set up renders ago.
  const placeRef = useRef<(who: Picked, date: string, half: Half, spot: BoardSpot, fromRect?: DOMRect) => void>(() => {});

  useLayoutEffect(() => {
    const before = flipFrom.current;
    if (!before) return;
    flipFrom.current = null;
    for (const [key, rect] of before) {
      const el = chipEl(key);
      if (!el) continue;
      const now = el.getBoundingClientRect();
      const dx = rect.left - now.left;
      const dy = rect.top - now.top;
      if (Math.abs(dx) < 1 && Math.abs(dy) < 1) continue;
      el.style.position = "relative";
      el.style.zIndex = "30";
      const anim = el.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: "translate(0, 0)" }], {
        duration: Math.min(450, 220 + Math.hypot(dx, dy) / 4),
        easing: "cubic-bezier(.2,.85,.25,1)",
      });
      const reset = () => {
        el.style.position = "";
        el.style.zIndex = "";
      };
      anim.onfinish = reset;
      anim.oncancel = reset;
    }
  }, [grid, flipTick]);

  // A fresh board (after applying, or another week) starts over from its
  // own proposal.
  const boardKey = useMemo(() => JSON.stringify(board.days.map((d) => [d.date, d.halves && HALVES.map((h) => d.halves![h].proposed)])), [board]);
  const [seenKey, setSeenKey] = useState(boardKey);
  if (seenKey !== boardKey) {
    setSeenKey(boardKey);
    setGrid(initialGrid(board, "proposed"));
    setPicked(null);
  }

  // Home opens this page by itself when a doctor's schedule for the week
  // changed since a manager last looked; it leaves what changed here.
  useEffect(() => {
    try {
      const raw = window.sessionStorage.getItem(CHANGE_NOTICE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as ChangeNotice;
      if (parsed.monday === board.monday) {
        setNotice(parsed);
        window.sessionStorage.removeItem(CHANGE_NOTICE_KEY);
      }
    } catch {}
  }, [board.monday]);

  useEffect(() => {
    if (!picked) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setPicked(null);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [picked]);

  const people = useMemo(() => new Map(board.people.map((p) => [p.id, p])), [board.people]);
  const providerNames = useMemo(() => {
    const m = new Map<string, string>();
    for (const d of board.days) for (const h of HALVES) for (const o of OFFICES) for (const p of d.halves?.[h].providers[o] ?? []) m.set(p.id, p.name);
    return m;
  }, [board.days]);
  const providerName = (id: string | null) => (id && providerNames.get(id)) || "a doctor";

  const { monday } = board;
  const range = `${formatShort(monday)} – ${formatShort(addDays(monday, 4))}`;

  // Every spot that differs from the live schedule, i.e. what Apply writes.
  const moves = useMemo(() => {
    const out: { date: string; half: Half; staffId: string; from: BoardSpot; to: BoardSpot }[] = [];
    for (const day of board.days) {
      if (!day.halves || day.locked) continue;
      for (const half of HALVES) {
        const row = grid[rowKey(day.date, half)];
        for (const [staffId, from] of Object.entries(day.halves[half].current)) {
          const to = row[staffId];
          if (to && !sameSpot(from, to)) out.push({ date: day.date, half, staffId, from, to });
        }
      }
    }
    return out;
  }, [board.days, grid]);

  // Drives follow the grid as people are moved, not just the planner's
  // proposal.
  const drivesBefore = useMemo(() => middayDrives(board.days, (d, h) => d.halves?.[h].current), [board.days]);
  const drivesNow = useMemo(() => middayDrives(board.days, (d, h) => grid[rowKey(d.date, h)]), [board.days, grid]);

  const matchesProposal = useMemo(
    () => board.days.every((d) => !d.halves || HALVES.every((h) => Object.entries(d.halves![h].proposed).every(([id, s]) => sameSpot(s, grid[rowKey(d.date, h)][id])))),
    [board.days, grid]
  );

  if (!ready) return null;
  if (!current?.isManager) {
    return <p className="text-sm font-bold opacity-60">Only managers can see the proposed schedule.</p>;
  }

  const isLocked = (date: string) => Boolean(board.days.find((d) => d.date === date)?.locked);

  // Slides a pill that didn't land anywhere back to where it was.
  function returnHome(who: Picked, fromRect: DOMRect | undefined) {
    if (!fromRect) return;
    flipFrom.current = new Map([[chipKey(who.date, who.half, who.staffId), fromRect]]);
    setFlipTick((t) => t + 1);
  }

  // Moves `staffId`'s spot in the target row. A doctor has one scribe, so
  // whoever already scribes there trades places with them. `fromRect` is
  // where the dragged pill was let go; a tap-to-move starts from the pill's
  // own spot.
  function place(who: Picked, date: string, half: Half, spot: BoardSpot, fromRect?: DOMRect) {
    setPicked(null);
    const key = rowKey(date, half);
    const row = grid[key];
    const person = people.get(who.staffId);
    const fail = (text: string | null) => {
      if (text) setMessage(text);
      returnHome(who, fromRect);
    };
    if (isLocked(date) || !row || !person) return fail(null);
    const when = `${formatDayShort(date)} ${half === "AM" ? "morning" : "afternoon"}`;
    if (!(who.staffId in row)) return fail(`${person.name} isn't on the schedule ${when}.`);
    let to = spot;
    if (to.kind === "PLACED" && to.role === "ROOMING" && person.isXray) to = { ...to, role: "XRAY" };
    if (to.kind === "PLACED" && to.role === "SCRIBE" && !person.canScribe) return fail(`${person.name} doesn't scribe.`);
    const prev = row[who.staffId];
    if (sameSpot(prev, to) && who.date === date && who.half === half) return fail(null);
    const next = { ...row, [who.staffId]: to };
    if (to.kind === "PLACED" && to.role === "SCRIBE") {
      const occupant = Object.keys(row).find((id) => id !== who.staffId && sameSpot(row[id], to));
      if (occupant) next[occupant] = prev.kind === "OUT" ? { kind: "FREE" } : prev;
    }
    const snap = snapshotRows([key]);
    const start = fromRect ?? chipEl(chipKey(who.date, who.half, who.staffId))?.getBoundingClientRect();
    if (start) snap.set(chipKey(date, half, who.staffId), start);
    flipFrom.current = snap;
    setMessage(null);
    setGrid({ ...grid, [key]: next });
  }
  placeRef.current = place;

  // Press on a pill and move a few pixels: it lifts out and follows the
  // pointer; let go over a cell (or a doctor's line, or x-ray) to drop it.
  // Barely moving counts as a tap instead (see the chip's onClick).
  function startDrag(e: ReactPointerEvent<HTMLElement>, who: Picked, person: BoardPerson) {
    if (e.button !== 0) return;
    suppressClick.current = false;
    const rect = e.currentTarget.getBoundingClientRect();
    const startX = e.clientX;
    const startY = e.clientY;
    const offX = startX - rect.left;
    const offY = startY - rect.top;
    let active = false;
    let overId: string | null = null;
    const move = (ev: PointerEvent) => {
      if (!active) {
        if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 5) return;
        active = true;
        window.getSelection()?.removeAllRanges();
        setPicked(null);
        setDragging({ who, person, w: rect.width, x: ev.clientX - offX, y: ev.clientY - offY });
      }
      ev.preventDefault();
      if (ghostRef.current) ghostRef.current.style.transform = `translate(${ev.clientX - offX}px, ${ev.clientY - offY}px)`;
      const hit = zoneAt(ev.clientX, ev.clientY);
      const id = hit && !isLocked(hit.date) ? hit.id : null;
      if (id !== overId) {
        overId = id;
        setOver(id);
      }
    };
    const end = (ev: PointerEvent) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
      if (!active) return;
      suppressClick.current = true;
      const ghostRect = ghostRef.current?.firstElementChild?.getBoundingClientRect();
      setOver(null);
      setDragging(null);
      const hit = ev.type === "pointerup" ? zoneAt(ev.clientX, ev.clientY) : null;
      if (hit) placeRef.current(who, hit.date, hit.half, hit.spot, ghostRect);
      else returnHome(who, ghostRect);
    };
    window.addEventListener("pointermove", move, { passive: false });
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
  }

  // A drop target: a whole cell, a doctor's scribe line or the x-ray line.
  // The innermost one under the pointer wins.
  function zone({
    id,
    date,
    half,
    spot,
    className = "",
    tint = "",
    style,
    children,
  }: {
    id: string;
    date: string;
    half: Half;
    spot: BoardSpot;
    className?: string;
    // The row's morning/afternoon background, replaced by the hover color
    // while something's dragged over it.
    tint?: string;
    style?: CSSProperties;
    children: ReactNode;
  }) {
    const editable = !isLocked(date);
    return (
      <div
        key={id}
        data-zone={id}
        data-zone-date={date}
        data-zone-half={half}
        data-zone-spot={JSON.stringify(spot)}
        className={`${className} transition-colors ${over === id ? "accent-bg-soft" : tint} ${picked && editable ? "cursor-pointer" : ""}`}
        style={style}
        onClick={
          picked && editable
            ? (e) => {
                e.stopPropagation();
                place(picked, date, half, spot);
              }
            : undefined
        }
      >
        {children}
      </div>
    );
  }

  function chip(person: BoardPerson, date: string, half: Half) {
    const day = board.days.find((d) => d.date === date)!;
    const h = day.halves![half];
    const spot = grid[rowKey(date, half)][person.id];
    const was = h.current[person.id];
    const changed = !sameSpot(spot, was);
    const isPlanned = changed && sameSpot(spot, h.proposed[person.id]);
    const fromPlan = isPlanned ? h.reasons[person.id] : undefined;
    const editable = !day.locked;
    const isPicked = picked?.staffId === person.id && picked.date === date && picked.half === half;
    const isDragged = dragging?.who.staffId === person.id && dragging.who.date === date && dragging.who.half === half;
    const title = [person.name, changed && `Was ${describeSpot(was, providerName)}`, fromPlan].filter(Boolean).join(" — ");
    return (
      <span
        key={person.id}
        data-chip={chipKey(date, half, person.id)}
        onPointerDown={editable ? (e) => startDrag(e, { date, half, staffId: person.id }, person) : undefined}
        onClick={
          editable
            ? (e) => {
                e.stopPropagation();
                if (suppressClick.current) {
                  suppressClick.current = false;
                  return;
                }
                if (picked && !isPicked && spot.kind === "PLACED" && spot.role === "SCRIBE") {
                  place(picked, date, half, spot);
                  return;
                }
                setPicked(isPicked ? null : { date, half, staffId: person.id });
                setPickedRect(isPicked ? null : e.currentTarget.getBoundingClientRect());
              }
            : undefined
        }
        title={title}
        className={`inline-flex max-w-full select-none items-center truncate rounded-full px-2 py-0.5 text-[11px] font-bold ${pillLook(person).className} ${
          editable ? "cursor-grab touch-none active:cursor-grabbing" : ""
        } ${changed ? `outline outline-2 outline-offset-1 ${isPlanned ? PLAN_OUTLINE : MINE_OUTLINE}` : ""} ${isPicked ? "ring-2 ring-slate-700 ring-offset-1" : ""} ${
          isDragged ? "opacity-25" : ""
        }`}
        style={pillLook(person).style}
      >
        <span className="truncate">{person.name}</span>
      </span>
    );
  }

  // The card under a tapped pill.
  function pickedCard() {
    if (!picked || !pickedRect) return null;
    const person = people.get(picked.staffId);
    const h = board.days.find((d) => d.date === picked.date)?.halves?.[picked.half];
    if (!person || !h) return null;
    const spot = grid[rowKey(picked.date, picked.half)][person.id];
    const live = h.current[person.id];
    const planned = h.proposed[person.id];
    const changed = !sameSpot(spot, live);
    const isPlanned = changed && sameSpot(spot, planned);
    const plannedElsewhere = !sameSpot(planned, live) && !sameSpot(planned, spot);
    const left = Math.max(8, Math.min(pickedRect.left + window.scrollX, window.scrollX + window.innerWidth - 300));
    return createPortal(
      <div
        className="absolute z-40 w-72 rounded-xl border border-slate-300 bg-white p-2 text-xs shadow-xl"
        style={{ left, top: pickedRect.bottom + window.scrollY + 6 }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="font-extrabold">
          {person.name}
          <span className="font-bold opacity-50">
            {" "}
            · {formatDayShort(picked.date)} {picked.half === "AM" ? "morning" : "afternoon"}
          </span>
        </div>
        <div className="mt-1">
          <span className="opacity-50">Live schedule: </span>
          <span className="font-bold">{describeSpot(live, providerName)}</span>
        </div>
        {changed ? (
          <div>
            <span className="opacity-50">Here: </span>
            <span className="font-bold">{describeSpot(spot, providerName)}</span>{" "}
            <span className={`font-extrabold ${isPlanned ? "text-amber-600" : "text-violet-700"}`}>· {isPlanned ? "planner's suggestion" : "your change"}</span>
          </div>
        ) : (
          <div className="font-bold opacity-50">No change from the live schedule.</div>
        )}
        {isPlanned && h.reasons[person.id] && (
          <div className="mt-1 rounded-lg bg-amber-50 px-1.5 py-1">
            <span className="font-extrabold text-amber-700">Why: </span>
            {h.reasons[person.id]}
          </div>
        )}
        {plannedElsewhere && (
          <div className="mt-1 rounded-lg bg-amber-50 px-1.5 py-1">
            <span className="font-extrabold text-amber-700">Planner suggested: </span>
            {describeSpot(planned, providerName)}
            {h.reasons[person.id] && <span className="opacity-70"> — {h.reasons[person.id]}</span>}
          </div>
        )}
        <div className="mt-1 text-[11px] font-bold opacity-40">Tap where they should go, or anywhere else to close.</div>
      </div>,
      document.body
    );
  }

  const chipsWhere = (date: string, half: Half, test: (s: BoardSpot) => boolean) => {
    const row = grid[rowKey(date, half)];
    return board.people.filter((p) => p.id in row && test(row[p.id]));
  };

  // Every cell gets light right/bottom lines so the grid reads like a table;
  // the afternoon row's bottom line is darker, closing off the day.
  // Mornings are tinted warm and afternoons cool, with a solid line between
  // them and a heavy one closing off the day.
  const cellLines = (half: Half) => `border-b border-r border-r-slate-200 ${half === "PM" ? "border-b-2 border-b-slate-500/80" : "border-b-slate-300"}`;

  // An office is three columns — doctors with their scribes, rooming, x-ray —
  // one person per line, so counting is just counting lines.
  function officeCells(date: string, half: Half, office: Office) {
    const h = board.days.find((d) => d.date === date)!.halves![half];
    const id = `${date}|${half}|${office}`;
    if (!h.open[office]) {
      return (
        <div key={office} className={`${cellLines(half)} col-span-3 flex items-center ${officeEdge(office)} bg-slate-100/60 px-2 text-[11px] font-bold opacity-50`}>
          Closed
        </div>
      );
    }
    const row = grid[rowKey(date, half)];
    const placedHere = (role: string, providerId: string | null = null) => (s: BoardSpot) =>
      s.kind === "PLACED" && s.office === office && s.role === role && (role !== "SCRIBE" || s.providerId === providerId);
    const rooming = chipsWhere(date, half, placedHere("ROOMING"));
    const xray = chipsWhere(date, half, placedHere("XRAY"));
    // Rooming as one compact box: two columns filled top to bottom, so 4
    // people are 2x2 and 5 are 3 + 2, with light lines between everyone.
    const roomingBox = (list: BoardPerson[]) => {
      const rows = Math.ceil(list.length / 2);
      const cols = list.length > 1 ? 2 : 1;
      return (
        <div className="grid grid-flow-col" style={{ gridTemplateRows: `repeat(${rows}, minmax(23px, auto))`, gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}>
          {list.map((p, i) => {
            const lastInColumn = i % rows === rows - 1 || i === list.length - 1;
            const firstColumn = cols === 2 && i < rows;
            return (
              <div
                key={p.id}
                className={`flex min-w-0 items-center px-0.5 ${lastInColumn ? "" : "border-b border-slate-200/80"} ${firstColumn ? "border-r border-slate-200/80" : ""}`}
              >
                {chip(p, date, half)}
              </div>
            );
          })}
        </div>
      );
    };
    const stack = (list: BoardPerson[], empty: ReactNode) => (
      <div className="divide-y divide-slate-200/80">
        {list.map((p) => (
          <div key={p.id} className="flex min-h-[23px] items-center">
            {chip(p, date, half)}
          </div>
        ))}
        {list.length === 0 && empty}
      </div>
    );
    return (
      <Fragment key={office}>
        {zone({
          id: `${id}|docs`,
          date,
          half,
          spot: { kind: "PLACED", office, role: "ROOMING", providerId: null },
          className: `${cellLines(half)} ${officeEdge(office)} px-1 py-0.5`,
          tint: ROW_TINT[half],
          children: (
            <div className="divide-y divide-slate-200/80">
              {h.providers[office].map((p) => {
                const scribe = board.people.find((s) => s.id in row && placedHere("SCRIBE", p.id)(row[s.id]));
                const needsScribe = !scribe && p.name.startsWith("Dr.");
                return zone({
                  id: `${id}|${p.id}`,
                  date,
                  half,
                  spot: { kind: "PLACED", office, role: "SCRIBE", providerId: p.id },
                  className: `flex min-h-[23px] min-w-0 items-center justify-between gap-1 ${needsScribe ? "-mx-1 px-1" : ""}`,
                  style: needsScribe ? NO_SCRIBE_STRIPES : undefined,
                  children: (
                    <>
                      <span className="truncate text-[11px] font-extrabold" style={{ color: doctorColor(p.name)?.onLight }}>
                        {p.name.replace(/^Dr\. /, "")}
                      </span>
                      {scribe
                        ? chip(scribe, date, half)
                        : needsScribe && (
                            <span className="shrink-0 rounded-full bg-amber-500 px-2 py-0.5 text-[10px] font-extrabold uppercase tracking-wide text-white shadow-sm">
                              No scribe
                            </span>
                          )}
                    </>
                  ),
                });
              })}
            </div>
          ),
        })}
        {zone({
          id: `${id}|rooming`,
          date,
          half,
          spot: { kind: "PLACED", office, role: "ROOMING", providerId: null },
          className: `${cellLines(half)} px-1 py-0.5`,
          tint: ROW_TINT[half],
          children:
            rooming.length === 0 ? <span className="text-[10px] font-bold text-amber-600">nobody</span> : roomingBox(rooming),
        })}
        {zone({
          id: `${id}|xray`,
          date,
          half,
          spot: { kind: "PLACED", office, role: "XRAY", providerId: null },
          className: `${cellLines(half)} border-l border-l-slate-300 px-1 py-0.5`,
          tint: XRAY_TINT[half],
          children: stack(xray, null),
        })}
      </Fragment>
    );
  }

  function listCell(date: string, half: Half, kind: "OUT" | "FREE") {
    return zone({
      id: `${date}|${half}|${kind}`,
      date,
      half,
      spot: { kind },
      className: `${cellLines(half)} flex flex-wrap content-start gap-0.5 p-1`,
      // One color down the whole column, not the morning/afternoon tints.
      tint: kind === "OUT" ? "bg-red-100/80" : "bg-emerald-100/70",
      children: chipsWhere(date, half, (s) => s.kind === kind).map((p) => chip(p, date, half)),
    });
  }

  // A half whose rooming is a full person or more off each office's fair
  // share — the planner's own "uneven half" — as the grid stands right now.
  function imbalance(date: string, half: Half): string | null {
    const h = board.days.find((d) => d.date === date)?.halves?.[half];
    if (!h) return null;
    const row = grid[rowKey(date, half)];
    const roomers = { BETHESDA: 0, GERMANTOWN: 0 } as Record<Office, number>;
    for (const spot of Object.values(row)) if (spot.kind === "PLACED" && spot.role === "ROOMING") roomers[spot.office]++;
    const dev = roomingDeviation(roomers, h.load, h.open, h.cap);
    if (!dev || Math.abs(dev.BETHESDA) < 1) return null;
    const heavy: Office = dev.BETHESDA > 0 ? "BETHESDA" : "GERMANTOWN";
    const light: Office = heavy === "BETHESDA" ? "GERMANTOWN" : "BETHESDA";
    const side = (o: Office) => {
      const docs = h.providers[o].length;
      return `${OFFICE_LABELS[o]} has ${roomers[o]} rooming for ${docs} doctor${docs === 1 ? "" : "s"}`;
    };
    const off = Math.round(Math.abs(dev.BETHESDA));
    return `Uneven ${formatDayShort(date)} ${half === "AM" ? "morning" : "afternoon"}: ${side(heavy)}, ${side(light)} — ${OFFICE_LABELS[heavy]} is about ${off} ${off === 1 ? "person" : "people"} over its share.`;
  }

  // Another week, or out of the planner. Moves of her own that weren't
  // applied would be lost, so that asks first; the planner's untouched
  // proposal is rebuilt on return anyway.
  function leave(href: string) {
    if (!matchesProposal && !window.confirm("Leave without applying your changes?")) return;
    router.push(href);
  }

  async function apply() {
    if (!current || moves.length === 0) return;
    setBusy(true);
    setMessage(null);
    try {
      const res = await fetch("/api/suggested-week/apply", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ monday, moves, actorId: current.id }),
      });
      const data = await res.json();
      if (!res.ok) {
        setMessage(data.error ?? "Couldn't apply the schedule.");
        return;
      }
      const parts = [`Applied ${data.applied} change${data.applied === 1 ? "" : "s"}.`];
      if (data.pinned > 0) parts.push(`Also held ${data.pinned} other spot${data.pinned === 1 ? "" : "s"} in place, since the moves shifted them.`);
      if (data.skipped > 0) parts.push(`Skipped ${data.skipped} that no longer fit (the schedule changed since this loaded).`);
      setMessage(parts.join(" "));
      startTransition(() => router.refresh());
    } catch {
      setMessage("Couldn't apply the schedule.");
    } finally {
      setBusy(false);
    }
  }

  const { before, after } = board;
  const metric = (label: string, b: number, a: number) => (
    <span>
      {label} {b}→<span className={a < b ? "text-emerald-600" : a > b ? "text-amber-600" : ""}>{a}</span>
    </span>
  );

  return (
    // select-none: a stray text selection (a doctor's name, say) turns the
    // next press into the browser dragging that text instead of a pill.
    <div className="relative left-1/2 w-bleed -translate-x-1/2 select-none" onClick={() => setPicked(null)} onDragStart={(e) => e.preventDefault()}>
      <div className="mx-auto max-w-[1600px] space-y-2 px-4 sm:px-8">
        <MobileDateBar
          label={range}
          value={monday}
          basePath="/suggested-week/"
          snap="week"
          prevHref={`/suggested-week/${addDays(monday, -7)}`}
          nextHref={`/suggested-week/${addDays(monday, 7)}`}
          prevLabel="Previous week"
          nextLabel="Next week"
        />
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
          <div className="min-w-[20rem] flex-1 basis-0">
            <div className="flex items-center gap-1.5">
              <button type="button" onClick={() => leave(`/suggested-week/${addDays(monday, -7)}`)} aria-label="Previous week" title="Previous week" className={NAV_BTN}>
                ←
              </button>
              <h1 className="text-base font-extrabold tracking-tight">Proposed schedule · {range}</h1>
              <button type="button" onClick={() => leave(`/suggested-week/${addDays(monday, 7)}`)} aria-label="Next week" title="Next week" className={NAV_BTN}>
                →
              </button>
            </div>
            <p className="text-xs font-bold opacity-50">
              Drag people between cells (or tap one to see why, then tap where they go). Outlined = not where the live schedule has them:{" "}
              <span className="rounded-full px-1.5 text-amber-600 outline outline-2 outline-amber-500">planner&apos;s suggestion</span>{" "}
              <span className="rounded-full px-1.5 text-violet-700 outline outline-2 outline-violet-600">your change</span>. Nothing changes until you apply.
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              disabled={busy || matchesProposal}
              onClick={() => setGrid(initialGrid(board, "proposed"))}
              className="text-xs font-bold opacity-60 hover:opacity-100 disabled:opacity-25"
            >
              Reset to proposal
            </button>
            <button
              type="button"
              disabled={busy || moves.length === 0}
              onClick={() => setGrid(initialGrid(board, "current"))}
              className="text-xs font-bold opacity-60 hover:opacity-100 disabled:opacity-25"
            >
              Clear changes
            </button>
            <button
              type="button"
              disabled={busy || refreshing || moves.length === 0}
              onClick={apply}
              className="accent-border accent-bg-soft rounded-full border-2 px-4 py-1.5 text-sm font-extrabold disabled:opacity-40"
            >
              {busy ? "Applying…" : moves.length === 0 ? "No changes" : `Apply ${moves.length} change${moves.length === 1 ? "" : "s"}`}
            </button>
            <button type="button" onClick={() => leave("/")} aria-label="Close the proposed schedule" title="Close" className={`${NAV_BTN} ml-1 text-lg`}>
              ×
            </button>
          </div>
        </div>
        {message && <p className="text-xs font-bold accent-text">{message}</p>}

        {notice && (
          <section className="accent-border accent-bg-soft rounded-2xl border-2 px-3 py-2">
            <div className="flex items-start justify-between gap-2">
              <h2 className="text-sm font-extrabold">Opened because doctors&apos; schedules changed</h2>
              <button type="button" className="text-xs font-bold opacity-60 hover:opacity-100" onClick={() => setNotice(null)}>
                Dismiss
              </button>
            </div>
            <ul className="text-sm">
              {notice.added.map((c, i) => (
                <li key={`a${i}`}>
                  <span className="opacity-60">{formatDayShort(c.date)} · </span>
                  <span className="font-extrabold">{c.provider}</span> {c.text}
                </li>
              ))}
              {notice.removed.map((c, i) => (
                <li key={`r${i}`}>
                  <span className="opacity-60">{formatDayShort(c.date)} · </span>
                  <span className="font-extrabold">{c.provider}</span> <span className="line-through opacity-60">{c.text}</span>{" "}
                  <span className="font-bold">— no longer, back on their usual schedule</span>
                </li>
              ))}
              {notice.template && <li className="font-bold">A doctor&apos;s regular weekly schedule was edited.</li>}
            </ul>
          </section>
        )}

        <div className="flex flex-wrap gap-x-4 gap-y-0.5 text-xs">
          <span className="font-extrabold">Doctor changes:</span>
          {board.providerChanges.length === 0 ? (
            <span className="font-bold opacity-50">none — everyone on their usual schedule</span>
          ) : (
            board.providerChanges.map((c, i) => (
              <span key={i}>
                <span className="opacity-50">{formatDayShort(c.date).split(",")[0]} </span>
                <span className="font-bold">{c.provider}</span> <span className="opacity-70">{c.text}</span>
              </span>
            ))
          )}
          <span className="flex gap-3 font-bold opacity-60" title="The planner's proposal against the live schedule">
            {metric("Uneven halves", before.unevenHalves, after.unevenHalves)}
            {metric("Far-office days", before.farDays, after.farDays)}
            {metric("Mid-day drives", drivesBefore, drivesNow)}
          </span>
        </div>

        <div className="overflow-x-auto pb-2">
          {/* Out shrinks to whoever's in it (just its header when nobody's out). */}
          <div className="grid min-w-[1100px] grid-cols-[5.75rem_fit-content(12rem)_minmax(10.5rem,1.8fr)_minmax(9rem,1.5fr)_fit-content(5.5rem)_minmax(10.5rem,1.8fr)_minmax(9rem,1.5fr)_fit-content(5.5rem)_minmax(6rem,1.2fr)] border-l border-t border-slate-200">
            <div className="row-span-2 border-b border-r border-slate-300" />
            <div className="row-span-2 border-b border-r border-slate-300 bg-red-600 px-2 py-1 text-xs font-extrabold text-white">Out</div>
            {OFFICES.map((o) => (
              <div
                key={o}
                className={`col-span-3 border-r border-r-slate-200 px-2 py-1 text-xs font-extrabold ${officeEdge(o)}`}
                style={{ background: OFFICE_COLOR[o], color: OFFICE_INK[o] }}
              >
                {OFFICE_LABELS[o]}
              </div>
            ))}
            <div className="row-span-2 border-b border-r border-slate-300 bg-emerald-200 px-2 py-1 text-xs font-extrabold text-emerald-950">Unassigned</div>
            {OFFICES.map((o) => (
              <Fragment key={o}>
                {["Doctor · scribe", "Rooming", "X-ray"].map((t, i) => (
                  <div
                    key={t}
                    className={`border-b border-r border-b-slate-300 border-r-slate-200 px-1 py-0.5 text-[10px] font-bold uppercase tracking-wide ${i === 0 ? officeEdge(o) : ""} ${
                      i === 2 ? "border-l border-l-slate-300 bg-slate-200/70 text-slate-600" : "opacity-60"
                    }`}
                  >
                    {t}
                  </div>
                ))}
              </Fragment>
            ))}

            {board.days.map((day) => {
              const [weekday, date] = formatDayShort(day.date).split(", ");
              const label = (half: Half, closesDay = half === "PM") => (
                <div className={`${cellLines(closesDay ? "PM" : "AM")} ${day.halves ? ROW_TINT[half] : ""} flex items-center gap-1 whitespace-nowrap px-1 leading-tight`}>
                  {(() => {
                    const flag = day.halves && !day.locked ? imbalance(day.date, half) : null;
                    return flag ? (
                      <button
                        type="button"
                        title={flag}
                        aria-label={flag}
                        onClick={(e) => {
                          e.stopPropagation();
                          setMessage(flag);
                        }}
                        className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-red-600 text-[11px] font-black leading-none text-white"
                      >
                        !
                      </button>
                    ) : (
                      <span className="w-4 shrink-0" />
                    );
                  })()}
                  <span className="flex-1 text-xs font-extrabold">
                    {half === "AM" && (
                      <>
                        {weekday} <span className="font-bold opacity-50">{date.replace(/^\w+ /, "")}</span>
                      </>
                    )}
                  </span>
                  {day.halves && <span className={`rounded px-1 text-[10px] font-extrabold ${HALF_BADGE[half]}`}>{HALF_SHORT[half]}</span>}
                </div>
              );
              if (!day.halves) {
                return (
                  <div key={day.date} className="contents">
                    {label("AM", true)}
                    <div className={`${cellLines("PM")} col-span-8 bg-slate-100/60 px-2 py-2 text-xs font-bold opacity-60`}>{day.locked}</div>
                  </div>
                );
              }
              return HALVES.map((half) => (
                <div key={`${day.date}|${half}`} className={`contents ${day.locked ? "[&>*]:opacity-50" : ""}`}>
                  {label(half)}
                  {listCell(day.date, half, "OUT")}
                  {OFFICES.map((o) => officeCells(day.date, half, o))}
                  {listCell(day.date, half, "FREE")}
                </div>
              ));
            })}
          </div>
        </div>
        {board.days.some((d) => d.locked && d.halves) && <p className="text-xs font-bold opacity-50">Dimmed days are already past and can&apos;t be changed here.</p>}
        <TimeOffList board={board} />
      </div>
      {dragging && createPortal(
        <div
          ref={ghostRef}
          className="pointer-events-none fixed left-0 top-0 z-50"
          style={{ width: dragging.w, transform: `translate(${dragging.x}px, ${dragging.y}px)` }}
        >
          <span
            className={`flex w-full -rotate-3 scale-110 items-center truncate rounded-full px-2 py-0.5 text-[11px] font-bold shadow-xl ring-1 ring-black/10 ${pillLook(dragging.person).className}`}
            style={pillLook(dragging.person).style}
          >
            {dragging.person.name}
          </span>
        </div>,
        document.body
      )}
      {pickedCard()}
    </div>
  );
}

const fmtDays = (n: number) => (n === 0 ? "0" : `${Math.floor(n) || ""}${n % 1 ? "½" : ""}`);

// Under the grid: days out per person this month and over the last three,
// fewest first, so whoever's had no time off lately is easy to spot (for a
// half day off when the schedule allows).
function TimeOffList({ board }: { board: WeekBoard }) {
  const { timeOff } = board;
  const byId = new Map(board.people.map((p) => [p.id, p]));
  const rows = timeOff.rows
    .filter((r) => byId.has(r.id))
    .sort((a, b) => a.recent - b.recent || a.month - b.month || byId.get(a.id)!.name.localeCompare(byId.get(b.id)!.name));
  if (rows.length === 0) return null;
  return (
    <section className="max-w-md pb-6 pt-2">
      <h2 className="text-sm font-extrabold">Time off</h2>
      <p className="mb-1 text-xs font-bold opacity-50">Days out, half days count as ½. Fewest first.</p>
      <table className="w-full text-sm">
        <thead>
          <tr className="text-left text-[11px] font-bold uppercase tracking-wide opacity-60">
            <th className="py-0.5 font-bold">Person</th>
            <th className="w-20 py-0.5 text-right font-bold">{timeOff.monthLabel}</th>
            <th className="w-24 py-0.5 text-right font-bold">{timeOff.recentLabel}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const person = byId.get(r.id)!;
            const look = pillLook(person);
            return (
              <tr key={r.id} className="border-t border-slate-200">
                <td className="py-0.5">
                  <span className={`inline-block rounded-full px-2 py-0.5 text-[11px] font-bold ${look.className}`} style={look.style}>
                    {person.name}
                  </span>
                </td>
                <td className="py-0.5 text-right font-bold tabular-nums">{fmtDays(r.month)}</td>
                <td className={`py-0.5 text-right font-extrabold tabular-nums ${r.recent === 0 ? "text-emerald-700" : ""}`}>{fmtDays(r.recent)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </section>
  );
}
