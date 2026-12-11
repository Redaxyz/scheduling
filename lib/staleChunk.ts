// After a new deploy, a page that was already open can ask for a script chunk
// the server no longer has ("Loading chunk 5483 failed."). Reloading picks up
// the new deploy, so that's done once instead of showing an error page. A
// second failure within a minute is a real problem and is shown and reported.
const KEY = "stale-chunk-reload-at";

export function reloadIfStaleChunk(error: unknown): boolean {
  const name = error instanceof Error ? error.name : "";
  const message = error instanceof Error ? error.message : String(error ?? "");
  if (name !== "ChunkLoadError" && !/Loading (CSS )?chunk [\w-]+ failed/i.test(message)) return false;
  try {
    if (Date.now() - Number(sessionStorage.getItem(KEY) ?? 0) < 60_000) return false;
    sessionStorage.setItem(KEY, String(Date.now()));
  } catch {
    // Storage blocked (private mode): don't risk a reload loop.
    return false;
  }
  window.location.reload();
  return true;
}
