"use client";

import { useRouter } from "next/navigation";
import { Fragment, useEffect, useMemo, useState, useTransition, type DragEvent, type ReactNode } from "react";
import { useWhoAmI } from "@/lib/whoami";
import { addDays, formatDayShort, formatShort } from "@/lib/date";
import { HALVES, OFFICES, OFFICE_LABELS, type Half, type Office } from "@/lib/types";
import { OFFICE_COLOR, OFFICE_INK } from "@/lib/colors";
import { sameSpot, type BoardSpot } from "@/lib/boardSpot";
import type { BoardPerson, WeekBoard } from "@/lib/weekBoard";
import CalendarNavLinks from "./CalendarNavLinks";
import { CHANGE_NOTICE_KEY, type ChangeNotice } from "./ProposedWeekButton";
import MobileDateBar from "./MobileDateBar";

// The proposed schedule as one grid: a row per weekday half (10 in all) and
// a column each for Out, Bethesda, Germantown and Unassigned. It opens on
// the planner's suggestion; people are dragged (or tapped, then tapped
// into place, on a touch screen) between cells, rows included, and
// "Apply" writes every spot that differs from the live schedule (see
// lib/weekBoard.ts).

const DRAG_MIME = "application/x-cfa-board";

type RowKey = string; // `${date}|${half}`
type Grid = Record<RowKey, Record<string, BoardSpot>>;
type Picked = { date: string; half: Half; staffId: string };

const rowKey = (date: string, half: Half): RowKey => `${date}|${half}`;
const HALF_SHORT: Record<Half, string> = { AM: "AM", PM: "PM" };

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

  const matchesProposal = useMemo(
    () => board.days.every((d) => !d.halves || HALVES.every((h) => Object.entries(d.halves![h].proposed).every(([id, s]) => sameSpot(s, grid[rowKey(d.date, h)][id])))),
    [board.days, grid]
  );

  if (!ready) return null;
  if (!current?.isManager) {
    return <p className="text-sm font-bold opacity-60">Only managers can see the proposed schedule.</p>;
  }

  const isLocked = (date: string) => Boolean(board.days.find((d) => d.date === date)?.locked);

  // Moves `staffId`'s spot in the target row. A doctor has one scribe, so
  // whoever already scribes there trades places with them.
  function place(who: Picked, date: string, half: Half, spot: BoardSpot) {
    setPicked(null);
    if (isLocked(date)) return;
    const key = rowKey(date, half);
    const row = grid[key];
    const person = people.get(who.staffId);
    if (!row || !person) return;
    const when = `${formatDayShort(date)} ${half === "AM" ? "morning" : "afternoon"}`;
    if (!(who.staffId in row)) {
      setMessage(`${person.name} isn't on the schedule ${when}.`);
      return;
    }
    let to = spot;
    if (to.kind === "PLACED" && to.role === "ROOMING" && person.isXray) to = { ...to, role: "XRAY" };
    if (to.kind === "PLACED" && to.role === "SCRIBE" && !person.canScribe) {
      setMessage(`${person.name} doesn't scribe.`);
      return;
    }
    const prev = row[who.staffId];
    if (sameSpot(prev, to)) return;
    const next = { ...row, [who.staffId]: to };
    if (to.kind === "PLACED" && to.role === "SCRIBE") {
      const occupant = Object.keys(row).find((id) => id !== who.staffId && sameSpot(row[id], to));
      if (occupant) next[occupant] = prev.kind === "OUT" ? { kind: "FREE" } : prev;
    }
    setMessage(null);
    setGrid({ ...grid, [key]: next });
  }

  function readDrag(e: DragEvent): Picked | null {
    try {
      const raw = e.dataTransfer.getData(DRAG_MIME);
      return raw ? (JSON.parse(raw) as Picked) : null;
    } catch {
      return null;
    }
  }

  // A drop target: a whole cell, a doctor's scribe line or the x-ray line.
  // Inner targets stop the event so the cell around them doesn't take it.
  function zone({ id, date, half, spot, className = "", children }: { id: string; date: string; half: Half; spot: BoardSpot; className?: string; children: ReactNode }) {
    const editable = !isLocked(date);
    return (
      <div
        key={id}
        className={`${className} ${over === id ? "accent-bg-soft" : ""} ${picked && editable ? "cursor-pointer" : ""}`}
        onDragOver={
          editable
            ? (e) => {
                if (!e.dataTransfer.types.includes(DRAG_MIME)) return;
                e.preventDefault();
                e.stopPropagation();
                e.dataTransfer.dropEffect = "move";
                if (over !== id) setOver(id);
              }
            : undefined
        }
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node)) setOver((o) => (o === id ? null : o));
        }}
        onDrop={
          editable
            ? (e) => {
                e.preventDefault();
                e.stopPropagation();
                setOver(null);
                const who = readDrag(e);
                if (who) place(who, date, half, spot);
              }
            : undefined
        }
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
    const fromPlan = changed && sameSpot(spot, h.proposed[person.id]) ? h.reasons[person.id] : undefined;
    const editable = !day.locked;
    const isPicked = picked?.staffId === person.id && picked.date === date && picked.half === half;
    const title = [person.name, changed && `Was ${describeSpot(was, providerName)}`, fromPlan].filter(Boolean).join(" — ");
    return (
      <span
        key={person.id}
        draggable={editable}
        onDragStart={(e) => {
          e.stopPropagation();
          e.dataTransfer.effectAllowed = "move";
          e.dataTransfer.setData(DRAG_MIME, JSON.stringify({ date, half, staffId: person.id } satisfies Picked));
        }}
        onDragEnd={() => setOver(null)}
        onClick={
          editable
            ? (e) => {
                e.stopPropagation();
                if (picked && !isPicked && spot.kind === "PLACED" && spot.role === "SCRIBE") {
                  place(picked, date, half, spot);
                  return;
                }
                setPicked(isPicked ? null : { date, half, staffId: person.id });
              }
            : undefined
        }
        title={title}
        className={`inline-flex max-w-full select-none items-center truncate rounded-full px-2 py-0.5 text-[11px] font-bold text-slate-700 ${
          editable ? "cursor-grab active:cursor-grabbing" : ""
        } ${changed ? "outline outline-2 outline-offset-1 outline-amber-500" : ""} ${isPicked ? "ring-2 ring-slate-700 ring-offset-1" : ""}`}
        style={{ background: person.color }}
      >
        <span className="truncate">{person.name}</span>
      </span>
    );
  }

  const chipsWhere = (date: string, half: Half, test: (s: BoardSpot) => boolean) => {
    const row = grid[rowKey(date, half)];
    return board.people.filter((p) => p.id in row && test(row[p.id]));
  };

  // Every cell gets light right/bottom lines so the grid reads like a table;
  // the afternoon row's bottom line is darker, closing off the day.
  const cellLines = (half: Half) => `border-b border-r border-r-slate-200 ${half === "PM" ? "border-b-slate-400/70" : "border-b-slate-200"}`;

  // An office is three columns — doctors with their scribes, rooming, x-ray —
  // one person per line, so counting is just counting lines.
  function officeCells(date: string, half: Half, office: Office) {
    const h = board.days.find((d) => d.date === date)!.halves![half];
    const id = `${date}|${half}|${office}`;
    if (!h.open[office]) {
      return (
        <div key={office} className={`${cellLines(half)} col-span-3 flex items-center border-l border-l-slate-300 bg-slate-100/60 px-2 text-[11px] font-bold opacity-50`}>
          Closed
        </div>
      );
    }
    const row = grid[rowKey(date, half)];
    const placedHere = (role: string, providerId: string | null = null) => (s: BoardSpot) =>
      s.kind === "PLACED" && s.office === office && s.role === role && (role !== "SCRIBE" || s.providerId === providerId);
    const rooming = chipsWhere(date, half, placedHere("ROOMING"));
    const xray = chipsWhere(date, half, placedHere("XRAY"));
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
          className: `${cellLines(half)} border-l border-l-slate-300 px-1 py-0.5`,
          children: (
            <div className="divide-y divide-slate-200/80">
              {h.providers[office].map((p) => {
                const scribe = board.people.find((s) => s.id in row && placedHere("SCRIBE", p.id)(row[s.id]));
                return zone({
                  id: `${id}|${p.id}`,
                  date,
                  half,
                  spot: { kind: "PLACED", office, role: "SCRIBE", providerId: p.id },
                  className: "flex min-h-[23px] min-w-0 items-center justify-between gap-1",
                  children: (
                    <>
                      <span className="truncate text-[11px] font-extrabold">{p.name.replace(/^Dr\. /, "")}</span>
                      {scribe
                        ? chip(scribe, date, half)
                        : p.name.startsWith("Dr.") && (
                            <span className="shrink-0 rounded-full border border-dashed border-amber-500 px-1.5 text-[10px] font-bold text-amber-600">no scribe</span>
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
          children: stack(rooming, <span className="text-[10px] font-bold text-amber-600">nobody</span>),
        })}
        {zone({
          id: `${id}|xray`,
          date,
          half,
          spot: { kind: "PLACED", office, role: "XRAY", providerId: null },
          className: `${cellLines(half)} px-1 py-0.5`,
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
      className: `${cellLines(half)} flex flex-wrap content-start gap-0.5 p-1 ${kind === "OUT" ? "bg-red-50/50" : ""}`,
      children: chipsWhere(date, half, (s) => s.kind === kind).map((p) => chip(p, date, half)),
    });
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
    <div className="relative left-1/2 w-bleed -translate-x-1/2" onClick={() => setPicked(null)}>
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
          <div className="min-w-0">
            <h1 className="text-base font-extrabold tracking-tight">Proposed schedule · {range}</h1>
            <p className="text-xs font-bold opacity-50">
              Drag people between cells (or tap one, then tap where they go). <span className="text-amber-600">Outlined</span> = different from the live
              schedule. Nothing changes until you apply.
            </p>
          </div>
          <div className="flex items-center gap-2">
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
            <CalendarNavLinks
              prevHref={`/suggested-week/${addDays(monday, -7)}`}
              nextHref={`/suggested-week/${addDays(monday, 7)}`}
              prevLabel="Previous week"
              nextLabel="Next week"
            />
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
            {metric("Mid-day drives", before.switches, after.switches)}
          </span>
        </div>

        <div className="overflow-x-auto pb-2">
          {/* Out shrinks to whoever's in it (just its header when nobody's out). */}
          <div className="grid min-w-[1000px] grid-cols-[4.75rem_fit-content(12rem)_minmax(10.5rem,2fr)_minmax(5rem,1fr)_minmax(4rem,0.7fr)_minmax(10.5rem,2fr)_minmax(5rem,1fr)_minmax(4rem,0.7fr)_minmax(6rem,1.2fr)] border-l border-t border-slate-200">
            <div className="row-span-2 border-b border-r border-slate-300" />
            <div className="row-span-2 border-b border-r border-slate-300 bg-red-600 px-2 py-1 text-xs font-extrabold text-white">Out</div>
            {OFFICES.map((o) => (
              <div
                key={o}
                className="col-span-3 border-l border-r border-l-slate-300 border-r-slate-200 px-2 py-1 text-xs font-extrabold"
                style={{ background: OFFICE_COLOR[o], color: OFFICE_INK[o] }}
              >
                {OFFICE_LABELS[o]}
              </div>
            ))}
            <div className="row-span-2 border-b border-r border-slate-300 bg-slate-200 px-2 py-1 text-xs font-extrabold">Unassigned</div>
            {OFFICES.map((o) => (
              <Fragment key={o}>
                {["Doctor · scribe", "Rooming", "X-ray"].map((t, i) => (
                  <div
                    key={t}
                    className={`border-b border-r border-b-slate-300 border-r-slate-200 px-1 py-0.5 text-[10px] font-bold uppercase tracking-wide opacity-60 ${i === 0 ? "border-l border-l-slate-300" : ""}`}
                  >
                    {t}
                  </div>
                ))}
              </Fragment>
            ))}

            {board.days.map((day) => {
              const [weekday, date] = formatDayShort(day.date).split(", ");
              const label = (half: Half, closesDay = half === "PM") => (
                <div className={`${cellLines(closesDay ? "PM" : "AM")} flex items-center justify-between gap-1 whitespace-nowrap px-1 leading-tight`}>
                  <span className="text-xs font-extrabold">
                    {half === "AM" && (
                      <>
                        {weekday} <span className="font-bold opacity-50">{date.replace(/^\w+ /, "")}</span>
                      </>
                    )}
                  </span>
                  <span className="text-[11px] font-bold opacity-50">{day.halves ? HALF_SHORT[half] : ""}</span>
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
      </div>
    </div>
  );
}
