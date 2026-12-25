import type { StatsEvent } from "../../shared/usage-stats";

type Of<E> = Extract<StatsEvent, { e: E }>;
type Action = Of<"action">;
type Source = Of<"session">["source"];
type Step = Of<"onboard">["step"];
type Row<E> = Omit<Of<E>, "h" | "c">;
type Emit = (event: Row<"session"> | Row<"action"> | Row<"exit">) => void;

// One automatic navigation, independent of the build watcher's reload-loop guard.
const RELOADING = "omb-stats-build-reload";
export function markBuildReload(store: Pick<Storage, "setItem">) {
  try { store.setItem(RELOADING, "1"); } catch { /* Storage can be unavailable. */ }
}
/** What reloaded this page by itself. public/offline.html saves "background" when the PC is back. */
export function buildReload(target: Window, consume = false): "update-restart" | "background" | undefined {
  try {
    const saved = target.sessionStorage?.getItem(RELOADING);
    const source = saved === "1" ? "update-restart" : saved === "background" ? saved : undefined;
    if (source && consume) target.sessionStorage.setItem(RELOADING, "");
    return source;
  } catch { return undefined; }
}

// The target is a local lookup key only. Never spread arguments into a row.
export function createJourney(emit: Emit) {
  const attempts = new Map<string, number>();
  let start = 0;
  let seq = 0;
  let step: Step | undefined;
  let awaitingInput = false;
  const seconds = () => Math.min(604_800, Math.max(0, Math.floor((performance.now() - start) / 1000)));
  const position = () => ({ t: seconds(), seq: ++seq });
  function begin(source: Source) {
    attempts.clear();
    start = performance.now();
    seq = 1;
    awaitingInput = source !== "user";
    emit({ e: "session", t: 0, seq: 1, source });
  }
  function input() {
    if (!seq || awaitingInput) begin("user");
  }
  function button(name: Action["name"], target = "", outcome: Action["outcome"] = "none") {
    input();
    if (name === "setup-back") step = "welcome";
    const key = name + "/" + target;
    const attempt = Math.min(9, (attempts.get(key) ?? 0) + 1);
    if (attempts.size >= 500 && !attempts.has(key)) attempts.delete(attempts.keys().next().value!);
    attempts.set(key, attempt);
    const row: Row<"action"> = { e: "action", ...position(), name, outcome, attempt };
    emit(row);
    // Keep click order even when requests finish out of order. If already flushed, the outcome stays unknown.
    return (result: Action["outcome"]) => { row.outcome = result; };
  }
  function leaveSetup() {
    if (!step) return;
    if (!seq) begin("user");
    emit({ e: "exit", what: "onboard-exit", step, reason: "clean", ...position() });
    step = undefined;
  }
  return {
    begin, input, button, leaveSetup, seconds,
    onboard(next: Step) { step = next; },
    hidden() { awaitingInput = true; },
    close(desktop: boolean) {
      leaveSetup();
      // Desktop window and app closes come from the host, after any close prompt.
      if (!desktop && seq) emit({ e: "exit", what: "window-close", ...position() });
    },
    reset() {
      attempts.clear();
      seq = 0;
      step = undefined;
      awaitingInput = false;
    },
  };
}
