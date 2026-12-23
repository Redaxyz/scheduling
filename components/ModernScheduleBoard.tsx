"use client";

import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState, useTransition, type ReactNode } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import type { DaySchedule, FreeStaffMember, PositionRef, ProviderCell } from "@/lib/schedule";
import type { SwapRequestView } from "@/lib/swap";
import { effectiveScheduleDate, formatDayShort, formatLong } from "@/lib/date";
import { nextOfficeDay, previousOfficeDay } from "@/lib/holidays";
import { HALVES, HALF_LABELS, OFFICES, OFFICE_LABELS, providerTakesScribe, type Half, type Office, type Role } from "@/lib/types";
import { useWhoAmI } from "@/lib/whoami";
import AutoRefresh from "@/components/AutoRefresh";
import ScheduleDateNav from "@/components/ScheduleDateNav";
import MobileDateBar from "@/components/MobileDateBar";
import ArrowKeyNav from "@/components/ArrowKeyNav";
import { HolidayIcon } from "@/components/HolidayDecor";
import { BIRTHDAY_CAKE, BIRTHDAY_FILL, isBirthday } from "@/lib/birthdays";
import { useDemoHolidayFor, useHoliday } from "@/components/HolidayProvider";
import { officeIsDark } from "@/lib/holidayTheme";
import { doctorColor, MY_PILL, staffPill } from "@/lib/homeColors";
import DayNote, { type DayNoteData } from "@/components/DayNote";
import ProposedWeekButton from "@/components/ProposedWeekButton";
import { DropZone, Pill, SwapControl, TakeRoleButton, lateTag, moveStaff, postJSON, type DropTarget } from "@/components/scheduleShared";

const SWAP_POLL_MS = 8000;

type Props = {
  date: string;
  day: DaySchedule;
  freeStaff: Record<Half, FreeStaffMember[]>;
  note: DayNoteData;
  workingHolidays: string[];
  closed: boolean;
};

// The modern Home page: literally half the screen per office instead of a
// grid of bordered cards — Bethesda white, Germantown black, edge to edge.
// Same data, same interactions (drag-to-reassign, remove, swap-request) as
// the classic ScheduleBoard, just laid out as a continuous, low-chrome
// column of names and dividers instead of a card per provider/role.
// An office's color, plus its holiday texture if a theme has one
// (lib/holidayTheme.ts; both are CSS variables).
function officeBackground(office: Office) {
  const b = office === "GERMANTOWN" ? "gt" : "bt";
  // Your own birthday's confetti (components/BirthdayCelebration.tsx) goes over everything.
  return { backgroundColor: `var(--${b}-bg)`, backgroundImage: `var(--bday-pattern, none), var(--${b}-pattern, none)` };
}

// A holiday texture is painted both on the full-page background behind
// Home and on each office's own block; this lines the block's texture up with
// the page's, so the stripes/leaves run on unbroken across the edge between
// them.
function useTextureOffset() {
  const ref = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<string | undefined>(undefined);
  useLayoutEffect(() => {
    const el = ref.current;
    const page = el?.closest("[data-home-page]");
    if (!el || !page) return;
    const measure = () => {
      const a = el.getBoundingClientRect();
      const b = page.getBoundingClientRect();
      setPosition(`${Math.round(b.left - a.left)}px ${Math.round(b.top - a.top)}px`);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(page);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return { ref, position };
}

// One office's share of the full-page background behind Home.
function BackgroundHalf({ office }: { office: Office }) {
  const texture = useTextureOffset();
  return (
    <div
      ref={texture.ref}
      className={`flex-1 ${office === "GERMANTOWN" ? "strip-dark-home" : "seam-left"}`}
      style={{ ...officeBackground(office), backgroundPosition: texture.position }}
    />
  );
}

// Every person's pill gets a thin edge in the opposite tone of the side
// it's on: white on a dark side, near-black on a light one.
function pillOutline(dark: boolean) {
  return dark ? "outline outline-[1.5px] -outline-offset-[1.5px] outline-white" : "outline outline-[1.5px] -outline-offset-[1.5px] outline-black/80";
}

// The small section labels (Morning, Afternoon, Rooming, X-ray): softly
// greyed normally, but on a holiday's colors and textures as solid and bold as
// the office names, so they stay readable.
function labelTone(holiday: string | null, dark: boolean, usual: string) {
  if (!holiday) return usual;
  return `font-extrabold ${dark ? "text-white" : "text-black"}`;
}

// The standing Frederick placement (see rosterRows below).
const FREDERICK = { weekday: 3, doctor: "Dr. McCormick", scribe: "Anna" }; // Thursday

export default function ModernScheduleBoard({ date, day, freeStaff, note, workingHolidays, closed }: Props) {
  const router = useRouter();
  const [, startTransition] = useTransition();
  const { current } = useWhoAmI();
  const currentId = current?.id ?? null;
  const isManager = current?.isManager ?? false;
  const [swapRequests, setSwapRequests] = useState<SwapRequestView[]>([]);

  const loadSwapRequests = useCallback(() => {
    const params = new URLSearchParams({ date });
    if (currentId) params.set("viewerId", currentId);
    fetch(`/api/swap-requests?${params}`)
      .then((r) => r.json())
      .then((data: SwapRequestView[]) => setSwapRequests(Array.isArray(data) ? data : []))
      .catch(() => {});
  }, [date, currentId]);

  useEffect(() => {
    loadSwapRequests();
    const id = window.setInterval(loadSwapRequests, SWAP_POLL_MS);
    return () => window.clearInterval(id);
  }, [loadSwapRequests]);

  function refresh() {
    startTransition(() => router.refresh());
    loadSwapRequests();
  }

  // Who's out for the day. (Anyone in but not placed yet isn't listed: the
  // "Add" buttons in each section already offer them.)
  // Thursday afternoons Dr. McCormick works in Frederick with his scribe:
  // the one placement outside Bethesda/Germantown, listed down here. Only
  // when he isn't in either office that afternoon, and his scribe is named
  // only if they're not out or placed somewhere here.
  const pm = OFFICES.map((office) => day.halves.PM[office]);
  const pmNames = pm.flatMap((slot) => [...slot.providers.flatMap((p) => (p.scribe ? [p.scribe.name] : [])), ...slot.rooming.map((c) => c.name), ...slot.xray.map((c) => c.name)]);
  const inFrederick = day.weekday === FREDERICK.weekday && !pm.some((slot) => slot.providers.some((p) => p.provider.name === FREDERICK.doctor));
  const frederickScribe = day.ooo.some((s) => s.name === FREDERICK.scribe) || pmNames.includes(FREDERICK.scribe) ? null : FREDERICK.scribe;
  const rosterRows = [
    { label: "Out of office", names: day.ooo.map((s) => s.name) },
    {
      label: "Frederick · afternoon",
      names: inFrederick ? [`${frederickScribe ? `${frederickScribe}, s` : "S"}cribe for ${FREDERICK.doctor}`] : [],
    },
  ].filter((row) => !closed && row.names.length > 0);

  // Bethesda always comes first — on top when the offices stack (phone),
  // on the left when they sit side by side — so the title and note above
  // always sit on white.
  const isToday = date === effectiveScheduleDate();
  const working = new Set(workingHolidays);
  const prevDate = previousOfficeDay(date, working);
  const nextDate = nextOfficeDay(date, working);
  // Holiday themes can turn either office dark (see lib/holidayTheme.ts).
  useDemoHolidayFor(date);
  const holiday = useHoliday();
  const btDark = officeIsDark(holiday, "BETHESDA");
  const gtDark = officeIsDark(holiday, "GERMANTOWN");
  const titleColor = btDark ? "text-white" : "text-slate-900";

  return (
    // -mt-4/-mb-[--main-pb] cancel <main>'s own padding (see app/layout.tsx) so
    // this reaches the true top and bottom of the viewport instead of
    // stopping at the edge of that padding — min-h-dvh (not a JS
    // measurement) is what makes the split run the full screen height even
    // on a short day, growing further on its own if content needs more.
    // Its own pb-[--main-pb] then keeps the last of the content (the
    // "Not assigned yet" / "Out of office" lines) clear of the dock, while
    // the background still runs behind it to the bottom edge.
    <div data-home-page className="relative left-1/2 -mb-[var(--main-pb)] -mt-4 min-h-dvh w-bleed -translate-x-1/2 pb-[var(--main-pb)] unfolded:side-dock:pb-0">
      <AutoRefresh intervalMs={20000} stale={{ kind: "day", period: date }} />
      <MobileDateBar
        label={formatDayShort(date)}
        value={date}
        basePath="/schedule/"
        snap="day"
        prevHref={`/schedule/${prevDate}`}
        nextHref={`/schedule/${nextDate}`}
        prevLabel="Previous day"
        nextLabel="Next day"
      />
      <ArrowKeyNav prevHref={`/schedule/${prevDate}`} nextHref={`/schedule/${nextDate}`} />

      {/* A separate full-height background layer behind everything, split
          the same way as the content — so the white/black still runs the
          full screen even though the actual content above (including the
          "not assigned" line) now sits at its own natural height near the
          top instead of being stretched or pinned to the very bottom. */}
      <div className="home-bg-layer absolute inset-0 z-0 flex flex-col lg:flex-row unfolded:flex-row">
        {OFFICES.map((office) => (
          <BackgroundHalf key={office} office={office} />
        ))}
      </div>

      {/* Floats over the split instead of sitting in its own bar above it.
          Side by side (computer, unfolded Duo) it's a two-column grid that
          matches the offices below, so the title stays over Bethesda/white
          on the left and — on a tablet, the one place the header still has
          date controls — those sit over Germantown/black on the right. On a
          phone the offices stack and it all sits over Bethesda. */}
      <div className="relative z-10 flex flex-wrap items-center justify-between gap-3 px-6 py-4 sm:px-10 lg:grid lg:grid-cols-2 lg:gap-x-20 unfolded:grid unfolded:grid-cols-2 unfolded:gap-x-20">
        <div className="min-w-0">
          {/* One line, always — .home-date-title shrinks the font to fit
              the white part of the screen rather than wrapping. */}
          <h1 className={`home-date-title font-extrabold tracking-tight ${titleColor}`}>{formatLong(date)}</h1>
          {!isToday && (
            <Link href={`/schedule/${effectiveScheduleDate()}`} className={`mr-3 text-sm font-bold hover:underline ${btDark ? "text-white/80" : "accent-text"}`}>
              Jump to today
            </Link>
          )}
          <div>
            <ProposedWeekButton dark={btDark} />
          </div>
          {current && isBirthday(current.name, date) && (
            <div className="mt-1 inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-sm font-extrabold text-slate-900 shadow-sm" style={{ background: BIRTHDAY_FILL }}>
              🎉 Happy birthday, {current.name}! {BIRTHDAY_CAKE}
            </div>
          )}
          <DayNote key={date} date={date} initial={note} textClass={titleColor} />
        </div>
        {/* Tablets only — everywhere else MobileDateBar, down by the dock,
            replaces it. */}
        <div className="text-slate-900 phone:hidden dockrow:hidden lg:justify-self-end lg:text-white">

          <ScheduleDateNav date={date} prevDate={prevDate} nextDate={nextDate} />
        </div>
      </div>

      <div className="relative z-10 flex flex-col lg:flex-row lg:items-stretch unfolded:flex-row unfolded:items-stretch">
        {OFFICES.map((office) => (
          <OfficeHalf
            key={office}
            date={date}
            office={office}
            day={day}
            freeStaff={freeStaff}
            currentId={currentId}
            isManager={isManager}
            swapRequests={swapRequests}
            onChanged={refresh}
            closed={closed}
            footer={
              office === "GERMANTOWN" &&
              rosterRows.length > 0 && (
                // On a phone the offices stack, so the seam-straddling rows
                // below can't work; they sit at the end of Germantown instead.
                <div className={`mt-10 space-y-4 border-t pt-6 lg:hidden unfolded:hidden ${gtDark ? "border-white/10" : "border-slate-900/10"}`}>
                  {rosterRows.map((row) => (
                    <div key={row.label}>
                      <div className={`text-[10px] font-bold uppercase tracking-[0.2em] ${gtDark ? "text-white/60" : "text-slate-900/60"}`}>{row.label}</div>
                      <p className={`mt-1 text-sm font-bold ${gtDark ? "text-white" : "text-slate-900"}`}>{row.names.join(", ")}</p>
                    </div>
                  ))}
                </div>
              )
            }
          />
        ))}
      </div>

      {/* Right below the content (the x-ray row), not pinned to the bottom
          of the full-height background — each half is exactly 50% wide so
          each label and its names meet right at the seam. "Out of office"
          is everyone absent the whole day. On the open Duo the page ends 5px
          under it, so Home fits one screen without scrolling. */}
      {rosterRows.length > 0 && (
        <div className="relative z-10 space-y-1.5 pb-3 max-lg:hidden unfolded:!block unfolded:pb-[5px]">
          {rosterRows.map((row) => (
            <div key={row.label} className="flex">
              <div className="seam-left flex w-1/2 justify-end pr-3 sm:pr-4">
                <span className={`text-[11px] font-bold uppercase tracking-widest ${btDark ? "text-white/70" : "text-slate-900/70"}`}>{row.label}</span>
              </div>
              <div className="flex w-1/2 justify-start pl-3 sm:pl-4">
                <span className={`text-[11px] font-bold uppercase tracking-widest ${gtDark ? "text-white/80" : "text-slate-900/80"}`}>{row.names.join(", ")}</span>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function OfficeHalf({
  date,
  office,
  day,
  freeStaff,
  currentId,
  isManager,
  swapRequests,
  onChanged,
  footer,
  closed,
}: {
  date: string;
  office: Office;
  day: DaySchedule;
  freeStaff: Record<Half, FreeStaffMember[]>;
  currentId: string | null;
  isManager: boolean;
  swapRequests: SwapRequestView[];
  onChanged: () => void;
  footer?: ReactNode;
  closed: boolean;
}) {
  const [error, setError] = useState<string | null>(null);
  const holiday = useHoliday();
  const dark = officeIsDark(holiday, office);
  const textureOffset = useTextureOffset();

  async function run(action: () => Promise<unknown>) {
    setError(null);
    try {
      await action();
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Something went wrong");
    }
  }

  function toggleSwap(half: Half, position: { role: Role; providerId: string | null; staffId: string }) {
    if (!currentId) return;
    run(() =>
      postJSON("/api/swap-requests", "POST", {
        date,
        half,
        office,
        role: position.role,
        providerId: position.providerId,
        positionStaffId: position.staffId,
        requestedByStaffId: currentId,
      })
    );
  }

  function respondSwap(requestId: string, accept: boolean) {
    if (!currentId) return;
    run(() => postJSON(`/api/swap-requests/${requestId}`, "POST", { staffId: currentId, accept }));
  }

  function dropOnto(half: Half, target: DropTarget, displaced?: PositionRef | null) {
    return (source: PositionRef) => run(() => moveStaff(date, half, source, target, displaced));
  }

  return (
    <div
      className={`flex-1 px-6 pb-8 pt-3 sm:px-10 sm:pb-12 sm:pt-4 unfolded:pb-[5px] ${office === "BETHESDA" ? "seam-left" : ""} ${dark ? "strip-dark text-white" : "strip-light text-slate-900"}`}
      ref={textureOffset.ref}
      style={{ ...officeBackground(office), backgroundPosition: textureOffset.position }}
    >
      <div className={`mb-8 flex items-baseline justify-between border-b pb-4 ${dark ? "border-white/10" : "border-slate-200"}`}>
        <h2 className="holiday-font flex items-center gap-2 text-2xl font-black uppercase tracking-tight sm:text-3xl">
          {OFFICE_LABELS[office]}
          {/* Holiday icons beside each office's name (nothing otherwise). */}
          <HolidayIcon office={office} className="h-8 w-8 sm:h-9 sm:w-9" />
        </h2>
        <span className={`text-[10px] font-bold uppercase tracking-[0.2em] ${labelTone(holiday, dark, dark ? "text-white/30" : "text-slate-400")}`}>
          {office === "BETHESDA" ? "BT" : "GT"}
        </span>
      </div>

      {error && <p className="mb-4 rounded-xl bg-red-500/10 px-3 py-1.5 text-xs font-bold text-red-400">{error}</p>}

      <div className="relative">
        <div className={dark ? "modern-half-divider bg-white/10" : "modern-half-divider bg-slate-200"} />
        <div className="modern-half-grid">
          {HALVES.map((half) => {
            const slot = day.halves[half][office];
            const free = freeStaff[half];
            const scribeEligible = free.filter((s) => s.canScribe);
            const reassignable = day.reassignable[half];
            const prefix = half.toLowerCase();

            return (
              <Fragment key={half}>
                <div data-cell={`${prefix}-label`} className={`text-[10px] font-bold uppercase tracking-[0.2em] ${labelTone(holiday, dark, dark ? "text-white/40" : "text-slate-400")}`}>
                  {HALF_LABELS[half]}
                </div>

                <div data-cell={`${prefix}-providers`}>
                  {closed || slot.providers.length === 0 ? (
                    <p className={`text-2xl font-black uppercase tracking-tight ${dark ? "text-white/25" : "text-slate-300"}`}>No office</p>
                  ) : (
                    // Side by side when they fit, one per line when they don't.
                    <div className="flex flex-wrap gap-x-6 gap-y-3">
                      {slot.providers.map((cell) => (
                        <ProviderRow
                          key={cell.provider.id}
                          date={date}
                          half={half}
                          office={office}
                          cell={cell}
                          scribeEligible={scribeEligible}
                          reassignable={reassignable}
                          run={run}
                          currentId={currentId}
                          isManager={isManager}
                          dark={dark}
                          swapRequests={swapRequests}
                          onToggleSwap={(p) => toggleSwap(half, p)}
                          onRespondSwap={respondSwap}
                          onDropStaff={dropOnto(
                            half,
                            { role: "SCRIBE", office, providerId: cell.provider.id },
                            cell.scribe
                              ? {
                                  office,
                                  half,
                                  role: "SCRIBE",
                                  providerId: cell.provider.id,
                                  staffId: cell.scribe.staffId,
                                  assignmentId: cell.scribe.assignmentId,
                                }
                              : null
                          )}
                        />
                      ))}
                    </div>
                  )}
                </div>

                {!closed && slot.providers.length > 0 && (
                  <>
                    <div data-cell={`${prefix}-rooming`}>
                      <RoleSection
                        title="Rooming"
                        role="ROOMING"
                        date={date}
                        half={half}
                        office={office}
                        cells={slot.rooming}
                        free={free}
                        reassignable={reassignable}
                        run={run}
                        currentId={currentId}
                        isManager={isManager}
                        dark={dark}
                        swapRequests={swapRequests}
                        onToggleSwap={(p) => toggleSwap(half, p)}
                        onRespondSwap={respondSwap}
                        onDropStaff={dropOnto(half, { role: "ROOMING", office, providerId: null })}
                      />
                    </div>

                    <div data-cell={`${prefix}-xray`}>
                      <RoleSection
                        title="X-ray"
                        role="XRAY"
                        date={date}
                        half={half}
                        office={office}
                        cells={slot.xray}
                        free={slot.xrayEligible}
                        reassignable={reassignable}
                        run={run}
                        currentId={currentId}
                        isManager={isManager}
                        dark={dark}
                        swapRequests={swapRequests}
                        onToggleSwap={(p) => toggleSwap(half, p)}
                        onRespondSwap={respondSwap}
                        onDropStaff={dropOnto(half, { role: "XRAY", office, providerId: null })}
                      />
                    </div>
                  </>
                )}
              </Fragment>
            );
          })}
        </div>
      </div>
      {footer}
    </div>
  );
}

function ProviderRow({
  date,
  half,
  office,
  cell,
  scribeEligible,
  reassignable,
  run,
  currentId,
  isManager,
  dark,
  swapRequests,
  onToggleSwap,
  onRespondSwap,
  onDropStaff,
}: {
  date: string;
  half: Half;
  office: Office;
  cell: ProviderCell;
  scribeEligible: FreeStaffMember[];
  reassignable: { id: string; name: string }[];
  run: (action: () => Promise<unknown>) => Promise<void>;
  currentId: string | null;
  isManager: boolean;
  dark: boolean;
  swapRequests: SwapRequestView[];
  onToggleSwap: (position: { role: Role; providerId: string | null; staffId: string }) => void;
  onRespondSwap: (requestId: string, accept: boolean) => void;
  onDropStaff: (source: PositionRef) => void;
}) {
  const canRemove = cell.scribe && (isManager || cell.scribe.staffId === currentId);
  const removeScribe = () =>
    cell.scribe!.assignmentId
      ? run(() => postJSON(`/api/assignments/${cell.scribe!.assignmentId}`, "DELETE"))
      : run(() => postJSON("/api/auto-override", "POST", { staffId: cell.scribe!.staffId, date, half }));

  const hoverClass = "ring-2 ring-[var(--theme-accent)]";
  const takesScribe = providerTakesScribe(cell.provider.name);
  const doctor = doctorColor(cell.provider.name);
  const holiday = useHoliday();

  return (
    <DropZone active={isManager && (takesScribe || !!cell.scribe)} onDrop={onDropStaff} hoverClassName={hoverClass} className={`flex grow flex-wrap items-center gap-2 py-1 ${dark ? "border-b border-white/10" : "border-b border-slate-100"}`}>
      {/* In a holiday theme the name is plain black/white (colored names
          wouldn't read on the holiday colors); a dot in the doctor's color
          keeps them matched to their scribe. */}
      {holiday && doctor && <span aria-hidden className="h-2.5 w-2.5 shrink-0 rounded-full ring-1 ring-black/20" style={{ background: doctor.pill }} />}
      <span className="truncate text-sm font-extrabold" style={doctor && !holiday ? { color: dark ? doctor.onDark : doctor.onLight } : undefined}>
        {cell.provider.name}
        {isBirthday(cell.provider.name, date) && <span aria-label="birthday"> {BIRTHDAY_CAKE}</span>}
        {cell.provider.lateMinutes && (
          <span className={`ml-1 font-bold ${dark ? "text-amber-400" : "text-amber-600"}`}>{lateTag(cell.provider.lateMinutes)}</span>
        )}
      </span>

      {cell.scribe ? (
        <span className="flex flex-wrap items-center gap-1.5">
          <Pill
            outlineClassName={pillOutline(dark)}
            trailing={isBirthday(cell.scribe.name, date) ? <span aria-label="birthday">{BIRTHDAY_CAKE}</span> : undefined}
            name={cell.scribe.name}
            color={(cell.scribe.staffId === currentId ? MY_PILL : staffPill(cell.scribe.name, dark))?.color ?? cell.scribe.color}
            textClassName={(cell.scribe.staffId === currentId ? MY_PILL : staffPill(cell.scribe.name, dark))?.textClassName}
            lateMinutes={cell.scribe.lateMinutes}
            timing={cell.scribe.timing}
            substitute={cell.scribe.substitute}
            draggable={isManager}
            position={{ office, half, role: "SCRIBE", providerId: cell.provider.id, staffId: cell.scribe.staffId, assignmentId: cell.scribe.assignmentId }}
            onRemove={canRemove ? removeScribe : undefined}
            leading={
              !isManager && (
                <SwapControl
                  position={{ role: "SCRIBE", providerId: cell.provider.id, staffId: cell.scribe.staffId }}
                  positionName={cell.scribe.name}
                  currentId={currentId}
                  swapRequests={swapRequests}
                  onToggleSwap={onToggleSwap}
                  onRespondSwap={onRespondSwap}
                />
              )
            }
          />
        </span>
      ) : takesScribe ? (
        <span className="flex flex-wrap items-center gap-2">
          <span className={`text-xs font-bold ${holiday ? (dark ? "text-white" : "text-black") : dark ? "text-red-400" : "text-red-600"}`}>OPEN</span>
          <TakeRoleButton
            dark={dark}
            options={scribeEligible}
            reassignable={reassignable}
            btnClassName={`rounded-full px-2 py-0.5 text-[10px] font-bold transition active:scale-95 ${
              dark ? "bg-white/10 text-white hover:bg-white/20" : "bg-slate-100 text-slate-700 hover:bg-slate-200"
            }`}
            onAssign={(staffId) =>
              run(() =>
                postJSON("/api/assignments", "POST", {
                  date,
                  half,
                  office,
                  role: "SCRIBE",
                  staffId,
                  providerId: cell.provider.id,
                })
              )
            }
          />
        </span>
      ) : null}
    </DropZone>
  );
}

function RoleSection({
  title,
  role,
  date,
  half,
  office,
  cells,
  free,
  reassignable,
  run,
  currentId,
  isManager,
  dark,
  swapRequests,
  onToggleSwap,
  onRespondSwap,
  onDropStaff,
}: {
  title: string;
  role: Role;
  date: string;
  half: Half;
  office: Office;
  cells: {
    id: string;
    name: string;
    color: string;
    staffId: string;
    providerName: string | null;
    auto?: boolean;
    lateMinutes?: number | null;
    timing?: string | null;
    addableByAnyone?: boolean;
  }[];
  free: FreeStaffMember[];
  reassignable: { id: string; name: string }[];
  run: (action: () => Promise<unknown>) => Promise<void>;
  currentId: string | null;
  isManager: boolean;
  dark: boolean;
  swapRequests: SwapRequestView[];
  onToggleSwap: (position: { role: Role; providerId: string | null; staffId: string }) => void;
  onRespondSwap: (requestId: string, accept: boolean) => void;
  onDropStaff: (source: PositionRef) => void;
}) {
  const hoverClass = "ring-2 ring-[var(--theme-accent)]";
  const addBtnClass = `rounded-full px-3 py-1 text-[11px] font-bold transition active:scale-95 ${
    dark ? "bg-white/10 text-white hover:bg-white/20" : "bg-slate-100 text-slate-700 hover:bg-slate-200"
  }`;

  // No top margin here — each RoleSection is its own grid cell now (see
  // .modern-half-grid in globals.css), so the grid's row-gap handles the
  // spacing above it instead of a margin baked into the section itself.
  return (
    <div>
      <div className={`mb-2 text-[10px] font-bold uppercase tracking-[0.2em] ${labelTone(useHoliday(), dark, dark ? "text-white/30" : "text-slate-400")}`}>{title}</div>
      <DropZone active={isManager} onDrop={onDropStaff} hoverClassName={hoverClass} className="min-h-8 rounded-lg p-1 -m-1">
        <div className="flex flex-wrap items-center gap-1.5">
          {cells.map((c) => {
            const canRemove = isManager || c.staffId === currentId || c.addableByAnyone;
            const doRemove = () =>
              c.auto
                ? run(() => postJSON("/api/auto-override", "POST", { staffId: c.staffId, date, half }))
                : run(() => postJSON(`/api/assignments/${c.id}`, "DELETE"));
            return (
              <span key={c.id} className="flex items-center gap-1">
                <Pill
                  outlineClassName={pillOutline(dark)}
                  trailing={isBirthday(c.name, date) ? <span aria-label="birthday">{BIRTHDAY_CAKE}</span> : undefined}
                  name={c.providerName ? `${c.name} — ${c.providerName}` : c.name}
                  color={(c.staffId === currentId ? MY_PILL : staffPill(c.name, dark))?.color ?? c.color}
                  textClassName={(c.staffId === currentId ? MY_PILL : staffPill(c.name, dark))?.textClassName}
                  lateMinutes={c.lateMinutes}
                  timing={c.timing}
                  draggable={isManager}
                  position={{ office, half, role, providerId: null, staffId: c.staffId, assignmentId: c.auto ? null : c.id }}
                  onRemove={canRemove ? doRemove : undefined}
                  leading={
                    !isManager && (
                      <SwapControl
                        position={{ role, providerId: null, staffId: c.staffId }}
                        positionName={c.name}
                        currentId={currentId}
                        swapRequests={swapRequests}
                        onToggleSwap={onToggleSwap}
                        onRespondSwap={onRespondSwap}
                      />
                    )
                  }
                />
              </span>
            );
          })}
          <TakeRoleButton
            dark={dark}
            options={free}
            reassignable={reassignable}
            btnClassName={addBtnClass}
            onAssign={(staffId) =>
              run(() =>
                postJSON("/api/assignments", "POST", {
                  date,
                  half,
                  office,
                  role,
                  staffId,
                })
              )
            }
          />
        </div>
      </DropZone>
    </div>
  );
}
