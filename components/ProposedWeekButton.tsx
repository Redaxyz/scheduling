"use client";

import { useEffect } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { addDays, easternToday, mondayOf, weekdayIndex } from "@/lib/date";
import { useWhoAmI } from "@/lib/whoami";

// The managers (Reda and Joanna) always get a button at the top of Home to
// the proposed schedule for the week being planned: this week Monday to
// Thursday, next week from Friday on (see app/suggested-week/page.tsx).
//
// And when a doctor's schedule for that week changes — an absence added or
// removed, a surgery half turned into clinic, a weekly template edit — the
// next time a manager lands on Home it opens the proposed schedule by
// itself, with what changed listed at the top. What each manager has seen
// is kept in this browser (localStorage), so each of them gets it once.

export type ChangeNotice = {
  monday: string;
  added: { date: string; provider: string; text: string }[];
  removed: { date: string; provider: string; text: string }[];
  template: boolean;
};

export const CHANGE_NOTICE_KEY = "cfa-proposed-change-notice";
const seenKey = (staffId: string, monday: string) => `cfa-proposed-seen:${staffId}:${monday}`;
const templateSeenKey = (staffId: string) => `cfa-proposed-template:${staffId}`;

type Status = { monday: string; changes: { key: string; date: string; provider: string; text: string }[]; templateKey: string };

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

export function plannedMonday(today = easternToday()) {
  return mondayOf(addDays(today, 3));
}

export default function ProposedWeekButton({ dark }: { dark: boolean }) {
  const router = useRouter();
  const { current } = useWhoAmI();
  const managerId = current?.isManager ? current.id : null;

  useEffect(() => {
    if (!managerId) return;
    const monday = plannedMonday();
    let cancelled = false;
    fetch(`/api/suggested-week/status?monday=${monday}`)
      .then((r) => (r.ok ? (r.json() as Promise<Status>) : null))
      .then((status) => {
        if (cancelled || !status) return;
        const seen = readJson<{ key: string; date: string; provider: string; text: string }[] | null>(seenKey(managerId, monday), null);
        const seenKeys = new Set((seen ?? []).map((c) => c.key));
        const nowKeys = new Set(status.changes.map((c) => c.key));
        const added = status.changes.filter((c) => !seenKeys.has(c.key));
        const removed = (seen ?? []).filter((c) => !nowKeys.has(c.key));
        // The first time a browser checks, there's no template on record
        // to compare with, so that one just gets remembered.
        const lastTemplate = window.localStorage.getItem(templateSeenKey(managerId));
        const template = lastTemplate !== null && lastTemplate !== status.templateKey;

        window.localStorage.setItem(seenKey(managerId, monday), JSON.stringify(status.changes));
        window.localStorage.setItem(templateSeenKey(managerId), status.templateKey);
        if (added.length === 0 && removed.length === 0 && !template) return;

        const notice: ChangeNotice = {
          monday,
          added: added.map(({ date, provider, text }) => ({ date, provider, text })),
          removed: removed.map(({ date, provider, text }) => ({ date, provider, text })),
          template,
        };
        window.sessionStorage.setItem(CHANGE_NOTICE_KEY, JSON.stringify(notice));
        router.push(`/suggested-week/${monday}`);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [managerId, router]);

  // Only ever rendered in the browser (no one's signed in during the
  // server render), so reading the clock here can't mismatch hydration.
  if (!managerId) return null;
  const today = easternToday();
  const weekday = weekdayIndex(today);
  const nextWeek = weekday === null || weekday === 4;

  return (
    <Link
      href={`/suggested-week/${plannedMonday(today)}`}
      className={`mt-1 inline-flex items-center gap-1.5 rounded-full border-2 px-3 py-1 text-sm font-extrabold shadow-sm ${
        dark ? "border-white/70 bg-white/90 text-slate-900" : "accent-border accent-bg-soft text-slate-900"
      }`}
    >
      Proposed schedule for {nextWeek ? "next" : "this"} week →
    </Link>
  );
}
