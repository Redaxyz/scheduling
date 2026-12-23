"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";

// While anything like this is on screen, the arrow keys belong to it, not to
// the page behind it: the date bar's calendar, the notification setup sheet,
// the "who are you?" picker (marked data-overlay), or any native <dialog>.
const OVERLAY_SELECTOR = '[role="dialog"], [aria-modal="true"], dialog[open], [data-overlay]';

function typingInField(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  return target.matches("input, textarea, select");
}

// Keyboard shortcut on a computer: ← and → go to the previous/next day (Home)
// or week/month (Schedule tab), the same pages the on-screen ← → buttons open.
// Left alone when a modifier is held (Cmd/Ctrl/Alt/Shift + arrow are text and
// browser shortcuts on Mac and Windows), while typing in a field, or while a
// popup is open. Renders nothing.
export default function ArrowKeyNav({ prevHref, nextHref }: { prevHref: string; nextHref: string }) {
  const router = useRouter();

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      if (e.defaultPrevented || e.repeat || e.isComposing) return;
      if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      if (typingInField(e.target) || typingInField(document.activeElement)) return;
      if (document.querySelector(OVERLAY_SELECTOR)) return;
      e.preventDefault();
      router.push(e.key === "ArrowLeft" ? prevHref : nextHref);
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [router, prevHref, nextHref]);

  return null;
}
