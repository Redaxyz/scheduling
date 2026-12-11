"use client";

import { useEffect } from "react";
import { reportClientError } from "@/lib/reportClientError";
import { reloadIfStaleChunk } from "@/lib/staleChunk";

// Catches what slips past React's error boundaries (app/error.tsx): errors in
// event handlers, timers and promises nobody awaited.
export default function ErrorReporter() {
  useEffect(() => {
    const onError = (e: ErrorEvent) => {
      const error = e.error ?? e.message;
      if (!reloadIfStaleChunk(error)) reportClientError(error);
    };
    const onRejection = (e: PromiseRejectionEvent) => {
      if (!reloadIfStaleChunk(e.reason)) reportClientError(e.reason);
    };
    window.addEventListener("error", onError);
    window.addEventListener("unhandledrejection", onRejection);
    return () => {
      window.removeEventListener("error", onError);
      window.removeEventListener("unhandledrejection", onRejection);
    };
  }, []);
  return null;
}
