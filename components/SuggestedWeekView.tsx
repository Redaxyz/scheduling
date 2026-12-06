"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState, useTransition } from "react";
import { useWhoAmI } from "@/lib/whoami";
import { addDays, formatDayShort, formatShort } from "@/lib/date";
import { HALVES, HALF_LABELS, OFFICES, OFFICE_LABELS, type Office } from "@/lib/types";
import type { OfficeView, Placement, PlanChange, WeekPlan } from "@/lib/suggestedWeek";
import CalendarNavLinks from "./CalendarNavLinks";
import { CHANGE_NOTICE_KEY, type ChangeNotice } from "./ProposedWeekButton";
import MobileDateBar from "./MobileDateBar";

function describe(p: Placement | null): string {
  if (!p) return "not placed";
  if (p.role === "SCRIBE") return `${OFFICE_LABELS[p.office]}, scribing for ${p.providerName ?? "a doctor"}`;
  if (p.role === "XRAY") return `${OFFICE_LABELS[p.office]}, x-ray`;
  return OFFICE_LABELS[p.office];
}

function Metric({ label, before, after, hint }: { label: string; before: number; after: number; hint: string }) {
  const tone = after < before ? "text-emerald-600" : after > before ? "text-amber-600" : "";
  return (
    <div className="rounded-xl border border-slate-200 px-3 py-2">
      <div className="text-[11px] font-bold uppercase tracking-wide opacity-50">{label}</div>
      <div className="text-lg font-extrabold">
        {before} → <span className={tone}>{after}</span>
      </div>
      <div className="text-[11px] font-bold leading-tight opacity-50">{hint}</div>
    </div>
  );
}

function OfficeBox({ office, view }: { office: Office; view: OfficeView }) {
  if (!view.open) {
    return <div className="rounded-xl bg-slate-50 p-2 text-xs font-bold opacity-50">{OFFICE_LABELS[office]} · closed</div>;
  }
  return (
    <div className="rounded-xl border border-slate-200 p-2 text-xs">
      <div className="flex flex-wrap items-baseline justify-between gap-x-2">
        <span className="font-extrabold">{OFFICE_LABELS[office]}</span>
        <span className="font-bold opacity-50">
          ~{view.patients} pts · {view.roomingBefore !== view.rooming.length && `${view.roomingBefore} → `}
          {view.rooming.length} rooming
        </span>
      </div>
      <ul className="mt-1 space-y-0.5">
        {view.providers.map((p) => (
          <li key={p.id}>
            <span className="font-bold">{p.name}</span>
            {p.scribe ? (
              <span className={p.scribeIsNew ? "accent-text font-extrabold" : "opacity-60"}>
                {" "}
                · {p.scribe}
                {p.scribeIsNew && " (suggested)"}
              </span>
            ) : (
              p.name.startsWith("Dr.") && <span className="font-bold text-amber-600"> · no scribe</span>
            )}
          </li>
        ))}
      </ul>
      <div className="mt-1.5 flex flex-wrap gap-1">
        {view.rooming.map((r) => (
          <span
            key={r.name}
            className={`rounded-full px-2 py-0.5 font-bold ${r.from ? "accent-bg-soft accent-text" : "bg-slate-100"}`}
            title={r.from ? `Moved here from ${r.from}` : undefined}
          >
            {r.name}
            {r.from && <span className="font-semibold opacity-70"> ← {r.from}</span>}
          </span>
        ))}
        {view.rooming.length === 0 && <span className="font-bold text-amber-600">Nobody rooming</span>}
      </div>
      {view.xray.length > 0 && <div className="mt-1 font-semibold opacity-50">X-ray: {view.xray.join(", ")}</div>}
    </div>
  );
}

export default function SuggestedWeekView({ plan }: { plan: WeekPlan }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const { current, ready } = useWhoAmI();
  const [selected, setSelected] = useState<Set<string>>(() => new Set(plan.changes.map((c) => c.key)));
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [notice, setNotice] = useState<ChangeNotice | null>(null);

  // Home opens this page by itself when a doctor's schedule for the week
  // changed since a manager last looked; it leaves what changed here.
  useEffect(() => {
    try {
      const raw = window.sessionStorage.getItem(CHANGE_NOTICE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as ChangeNotice;
      if (parsed.monday === plan.monday) {
        setNotice(parsed);
        window.sessionStorage.removeItem(CHANGE_NOTICE_KEY);
      }
    } catch {}
  }, [plan.monday]);

  const { monday } = plan;
  const friday = addDays(monday, 4);
  const range = `${formatShort(monday)} – ${formatShort(friday)}`;

  // A fresh plan (after applying, or after navigating weeks) selects all of
  // its own changes again.
  const [planKey, setPlanKey] = useState(plan.changes.map((c) => c.key).join(","));
  const currentKey = plan.changes.map((c) => c.key).join(",");
  if (planKey !== currentKey) {
    setPlanKey(currentKey);
    setSelected(new Set(plan.changes.map((c) => c.key)));
  }

  if (!ready) return null;
  if (!current?.isManager) {
    return <p className="text-sm font-bold opacity-60">Only managers can see the proposed schedule.</p>;
  }

  const byDate = new Map<string, PlanChange[]>();
  for (const c of plan.changes) byDate.set(c.date, [...(byDate.get(c.date) ?? []), c]);

  function toggle(key: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  async function apply() {
    if (!current || selected.size === 0) return;
    setBusy(true);
    setMessage(null);
    try {
      const res = await fetch("/api/suggested-week/apply", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ monday, keys: [...selected], actorId: current.id }),
      });
      const data = await res.json();
      if (!res.ok) {
        setMessage(data.error ?? "Couldn't apply the suggestions.");
        return;
      }
      const parts = [`Applied ${data.applied} change${data.applied === 1 ? "" : "s"}.`];
      if (data.pinned > 0) parts.push(`Also kept ${data.pinned} other spot${data.pinned === 1 ? "" : "s"} as planned, since the move shifted them.`);
      if (data.skipped > 0) parts.push(`Skipped ${data.skipped} that no longer fit (the schedule changed since this loaded).`);
      setMessage(parts.join(" "));
      startTransition(() => router.refresh());
    } catch {
      setMessage("Couldn't apply the suggestions.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="relative left-1/2 w-bleed -translate-x-1/2">
      <div className="mx-auto max-w-[1600px] space-y-3 px-4 sm:px-8">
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
        <div className="flex items-center justify-between gap-x-3">
          <div className="min-w-0">
            <h1 className="text-base font-extrabold tracking-tight">Proposed schedule · {range}</h1>
            <p className="text-xs font-bold opacity-50">
              Built from the doctors&apos; templates and everyone&apos;s time off as entered right now. Nothing changes until you apply it.
            </p>
          </div>
          <CalendarNavLinks
            prevHref={`/suggested-week/${addDays(monday, -7)}`}
            nextHref={`/suggested-week/${addDays(monday, 7)}`}
            prevLabel="Previous week"
            nextLabel="Next week"
          />
        </div>

        {notice && (
          <section className="accent-border accent-bg-soft rounded-2xl border-2 p-3">
            <div className="flex items-start justify-between gap-2">
              <h2 className="text-sm font-extrabold">Opened because doctors&apos; schedules changed</h2>
              <button type="button" className="text-xs font-bold opacity-60 hover:opacity-100" onClick={() => setNotice(null)}>
                Dismiss
              </button>
            </div>
            <ul className="mt-1 text-sm">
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
            <p className="mt-1 text-xs font-bold opacity-60">
              {plan.changes.length === 0
                ? "The schedule as it stands still works — no moves needed."
                : "The suggested moves below account for this; each one says why."}
            </p>
          </section>
        )}

        <section className="rounded-2xl border border-slate-200 p-3">
          <h2 className="text-sm font-extrabold">Doctor schedule changes this week</h2>
          {plan.providerChanges.length === 0 ? (
            <p className="mt-1 text-xs font-bold opacity-50">None — every doctor is on their usual weekly schedule.</p>
          ) : (
            <div className="mt-1.5 space-y-1.5">
              {[...new Set(plan.providerChanges.map((c) => c.date))].map((date) => (
                <div key={date}>
                  <div className="text-[11px] font-bold uppercase tracking-wide opacity-50">{formatDayShort(date)}</div>
                  <ul className="text-sm">
                    {plan.providerChanges
                      .filter((c) => c.date === date)
                      .map((c, i) => (
                        <li key={i}>
                          <span className="font-extrabold">{c.provider}</span> <span className="opacity-70">{c.text}</span>
                        </li>
                      ))}
                  </ul>
                </div>
              ))}
            </div>
          )}
        </section>

        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
          <Metric
            label="Uneven half-days"
            before={plan.before.unevenHalves}
            after={plan.after.unevenHalves}
            hint="An office a full person or more off its share of rooming for its patient load"
          />
          <Metric label="Far-office days" before={plan.before.farDays} after={plan.after.farDays} hint="Days someone works at the office that isn't their preferred one" />
          <Metric
            label="Mid-day drives"
            before={plan.before.switches}
            after={plan.after.switches}
            hint="Switching offices at lunch (scribes following their doctors not counted)"
          />
        </div>

        <section className="rounded-2xl border border-slate-200 p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-extrabold">
              {plan.changes.length === 0 ? "No changes suggested" : `${plan.changes.length} suggested change${plan.changes.length === 1 ? "" : "s"}`}
            </h2>
            {plan.changes.length > 0 && (
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  className="text-xs font-bold opacity-60 hover:opacity-100"
                  onClick={() => setSelected(selected.size === plan.changes.length ? new Set() : new Set(plan.changes.map((c) => c.key)))}
                >
                  {selected.size === plan.changes.length ? "Select none" : "Select all"}
                </button>
                <button
                  type="button"
                  disabled={busy || pending || selected.size === 0}
                  onClick={apply}
                  className="accent-border accent-bg-soft rounded-full border-2 px-4 py-1.5 text-sm font-extrabold disabled:opacity-40"
                >
                  {busy ? "Applying…" : `Apply ${selected.size}`}
                </button>
              </div>
            )}
          </div>
          {message && <p className="mt-2 text-xs font-bold accent-text">{message}</p>}
          {plan.changes.length === 0 && (
            <p className="mt-1 text-xs font-bold opacity-50">Everyone movable is already where the plan would put them.</p>
          )}
          <div className="mt-2 space-y-2">
            {[...byDate.entries()].map(([date, changes]) => (
              <div key={date}>
                <div className="text-[11px] font-bold uppercase tracking-wide opacity-50">{formatDayShort(date)}</div>
                <ul className="mt-0.5 space-y-0.5">
                  {changes.map((c) => (
                    <li key={c.key}>
                      <label className="flex cursor-pointer items-start gap-2 text-sm">
                        <input type="checkbox" className="mt-1" checked={selected.has(c.key)} onChange={() => toggle(c.key)} />
                        <span>
                          <span className="font-extrabold">{c.name}</span>
                          <span className="opacity-50"> · {HALF_LABELS[c.half].toLowerCase()} · </span>
                          <span className="opacity-70">{describe(c.from)}</span>
                          <span className="font-bold"> → {c.to ? describe(c.to) : "leaves at lunch"}</span>
                          <span className="block text-xs font-semibold opacity-50">{c.reason}</span>
                        </span>
                      </label>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        </section>

        <div className="space-y-3">
          {plan.days.map((day) => (
            <section key={day.date} className="rounded-2xl border border-slate-200 p-3">
              <h2 className="text-sm font-extrabold">
                {formatDayShort(day.date)}
                {day.skipped && <span className="font-bold opacity-50"> · {day.skipped}</span>}
              </h2>
              {day.halves && (
                <div className="mt-1.5 grid gap-3 lg:grid-cols-2">
                  {HALVES.map((half) => (
                    <div key={half}>
                      <div className="mb-1 text-[11px] font-bold uppercase tracking-wide opacity-50">{HALF_LABELS[half]}</div>
                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                        {OFFICES.map((o) => (
                          <OfficeBox key={o} office={o} view={day.halves![half].offices[o]} />
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>
          ))}
        </div>
      </div>
    </div>
  );
}
