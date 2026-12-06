"use client";

import Link from "next/link";
import { useWhoAmI } from "@/lib/whoami";

// Managers only: the weekly planner's suggestion for this week (see
// app/suggested-week).
export default function SuggestedWeekLink({ monday }: { monday: string }) {
  const { current } = useWhoAmI();
  if (!current?.isManager) return null;
  return (
    <Link href={`/suggested-week/${monday}`} className="text-xs font-bold opacity-50 hover:opacity-100">
      Suggested schedule →
    </Link>
  );
}
