// First installs that run hidden on this PC, by AI. Kept outside the card that starts them, so leaving it
// and coming back finds them where they are.
import { useEffect, useRef, useSyncExternalStore } from "react";
import { WITH_GIT, type FirstInstall } from "../../shared/provider-update";
import { AI_PROGRESS_MS, PROGRESS_MISSES } from "@/lib/ai-updates";
import { api, lastEngineCheck, type InstanceInfo } from "@/state/store";
import { accountReady } from "./accounts";
import { forgetInstallSignIn, noteInstallSignIn } from "./use-engine-install";

type Installs = Record<string, FirstInstall>;

/** One press's install, or one another window started. `known`: the server has it, so its answers count for it. */
interface Job { signIn?: string; openWindow?: () => void; sent?: Promise<unknown>; known: boolean; cancelled?: boolean; cancelling?: boolean }

let runs: Installs = {};
let following = false;
let reload: (mode?: false) => unknown = () => {};
const jobs = new Map<string, Job>();
const listeners = new Set<() => void>();

function publish(next: Installs) {
  runs = next;
  for (const listener of listeners) listener();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

export function forgetFirstInstall(kind: string) {
  if (!runs[kind]) return;
  const { [kind]: _gone, ...rest } = runs;
  publish(rest);
}

/** A PC that slept can leave a question without an answer: then the next one is asked. */
const ANSWER_MS = 10_000;
/** How often an installed AI that does not answer yet is asked again. */
const CHECK_MS = 5000;
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function answered<T>(work: T | Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("no answer")), ANSWER_MS); })])
    .finally(() => clearTimeout(timer));
}

/** Ends the request with the wait: a browser holds only a few open at once. */
function ask(path: string, init?: RequestInit): Promise<any> {
  const stop = new AbortController();
  return answered(api(path, { ...init, signal: stop.signal })).finally(() => stop.abort());
}

const read = async (): Promise<Installs> => (await ask("/api/engine-installs")).installs ?? {};
const path = (id: string, action: string) => `/api/instances/${encodeURIComponent(id)}/${action}`;

/** The rows after a fresh check, on screen too. */
async function check(): Promise<InstanceInfo[]> {
  // The check itself can hang: then what the server saw last is shown.
  await answered(reload()).catch(() => answered(reload(false)));
  return answered(lastEngineCheck());
}

function settle(kind: string, job: Job, run?: FirstInstall) {
  if (jobs.get(kind) !== job) return;
  jobs.delete(kind);
  if (job.signIn) forgetInstallSignIn(job.signIn);
  if (run) publish({ ...runs, [kind]: run });
  else forgetFirstInstall(kind);
}

/** The row changes once the engine check has seen the AI, so it goes straight from installing to its one next step.
 * Without `run` the server knows of no install: Wink restarted meanwhile, or the press never arrived. Of Git that says nothing: Cancel ends its record too. */
async function end(kind: string, job: Job, run?: FirstInstall) {
  job.known = false;
  const failed: FirstInstall = { status: "failed", lines: runs[kind]?.lines ?? [] };
  if (job.cancelled) return settle(kind, job);
  if (kind === "git") return settle(kind, job, run?.status === "window" ? { ...failed, ...run, status: "failed" } : run);
  if (run?.status === "window") {
    settle(kind, job);
    job.openWindow?.();
    return;
  }
  if (run?.status === "failed") return settle(kind, job, run);
  let misses = 0;
  for (let first = true; jobs.get(kind) === job; first = false) {
    if (!first) await wait(CHECK_MS);
    if (job.cancelled) return settle(kind, job);
    let rows: InstanceInfo[];
    try {
      rows = await check();
      if (jobs.get(kind) !== job) return;
      if (job.cancelled) return settle(kind, job);
      if (!rows.some((row) => row.driverKind === kind && row.snapshot.state === "available")) {
        // Only an answer counts: a check that got none is in the catch below.
        if (run && ++misses < PROGRESS_MISSES) continue;
        return settle(kind, job, { ...failed, ...run, status: "failed" });
      }
    } catch { continue; }
    if (job.signIn) await startSignIn(job.signIn, rows, () => jobs.get(kind) === job && !job.cancelled);
    return settle(kind, job, job.cancelled ? undefined : run ?? { status: "installed", lines: [] });
  }
}

async function startSignIn(id: string, rows: InstanceInfo[], wanted: () => boolean) {
  // Its ten minutes start now: until the sign-in shows on its own row, nothing covers the card.
  noteInstallSignIn(id, true);
  // A window that opens later must not start it a second time.
  await ask(path(id, "install"), { method: "DELETE" }).catch(() => {});
  if (!wanted()) return;
  const row = rows.find((each) => each.instanceId === id);
  if (!row || (accountReady(row) && !row.snapshot.retainedSignIn)) return;
  try {
    await ask(path(id, "sign-in"), { method: "POST", body: JSON.stringify({ device: false }) });
    await answered(reload());
  } catch {
    // The row still offers its Sign In button.
  }
}

function adopt(kind: string, run: FirstInstall) {
  const job: Job = { signIn: run.signIn, known: true };
  jobs.set(kind, job);
  if (job.signIn) noteInstallSignIn(job.signIn, true);
  publish({ ...runs, [kind]: { ...run, status: "installing" } });
  return job;
}

/** Git goes on beside the AI it came with; one that ended already only says how. */
function showGit(run?: FirstInstall) {
  if (jobs.has("git")) return;
  if (!run) forgetFirstInstall("git");
  else if (run.status === "installing") adopt("git", run);
  else publish({ ...runs, git: run });
}

async function follow() {
  if (following) return;
  following = true;
  while ([...jobs.values()].some((job) => job.known)) {
    await wait(AI_PROGRESS_MS);
    // An answer says nothing of an install that started after its question.
    const asked = [...jobs].filter(([, job]) => job.known);
    let now: Installs;
    try { now = await read(); } catch { continue; }
    if (now.git?.status === "installing") showGit(now.git);
    for (const [kind, job] of asked) {
      if (jobs.get(kind) !== job || !job.known) continue;
      const run = now[kind];
      if (run?.status === "installing") publish({ ...runs, [kind]: run });
      else void end(kind, job, run);
    }
  }
  following = false;
}

/** Installs an AI without a window, or joins the install already running. `signIn` starts that account's sign-in at the end;
 * `openWindow` runs when the hidden install cannot start. */
export async function startFirstInstall(row: InstanceInfo, signIn: string | undefined, openWindow: () => void): Promise<boolean> {
  const kind = row.driverKind;
  if (jobs.has(kind)) return true;
  const job: Job = { signIn, openWindow, known: false };
  jobs.set(kind, job);
  if (signIn) noteInstallSignIn(signIn, true);
  publish({ ...runs, [kind]: { status: "installing", lines: [] } });
  const press = ask(path(row.instanceId, "install"), { method: "POST", body: JSON.stringify({ signIn }) });
  job.sent = press.catch(() => {});
  try {
    // Without a word of the installs the answer was cut short: what the server has decides.
    const { installs }: { installs?: Installs } = await press;
    if (installs) showGit(installs.git);
  } catch (error) {
    // Only a clear no opens the window: after a lost answer the install may be running.
    if (Number((error as { status?: unknown }).status) < 500) {
      void end(kind, job, { status: "window", lines: [] });
      return false;
    }
  }
  job.known = true;
  void follow();
  return true;
}

/** Ends an AI's install with everything it started; the row then offers Install again. */
export async function cancelFirstInstall(row: InstanceInfo) {
  const job = jobs.get(row.driverKind);
  if (!job || job.cancelling) return;
  job.cancelled = job.cancelling = true;
  publish({ ...runs });
  await job.sent;
  try {
    const { installs = {} } = await ask(path(row.instanceId, "install"), { method: "DELETE" });
    const git = jobs.get("git");
    if (git && !installs.git) settle("git", git);
    if (!installs[row.driverKind]) settle(row.driverKind, job);
    await answered(reload());
  } catch {
    // Its end still shows in the next progress answer.
  }
  job.cancelling = false;
  publish({ ...runs });
}

export const cancelling = (kind: string) => jobs.get(kind)?.cancelling === true;

/** The one row that speaks of Git: an AI it came with that works, else the one still installing, else one that was there. */
export function gitRowId(installs: Installs, rows: readonly InstanceInfo[]): string | undefined {
  const able = installs.git ? rows.filter((row) => WITH_GIT.has(row.driverKind)) : [];
  const works = able.filter((row) => row.snapshot.state === "available");
  return (works.find((row) => installs[row.driverKind]) ?? able.find((row) => installs[row.driverKind]?.status === "installing") ?? works[0])?.instanceId;
}

/** Git alone, after it failed beside an AI. */
export async function startGitInstall() {
  if (jobs.has("git")) return;
  const job = adopt("git", { status: "installing", lines: [] });
  job.known = false;
  try {
    const { installs }: { installs?: Installs } = await ask("/api/engine-installs", { method: "POST" });
    // No word of Git: it is there by now.
    if (installs?.git?.status !== "installing") return settle("git", job, installs?.git);
  } catch {
    // Lost on the way: what the server has decides.
  }
  job.known = true;
  void follow();
}

/** The hidden installs, also one that another screen started or that ended while no window was open. */
export function useFirstInstalls(refresh: (mode?: false) => unknown): Installs {
  const latest = useRef(refresh);
  latest.current = refresh;
  useEffect(() => {
    reload = (mode) => latest.current(mode);
    if (!window.ogb?.openEngineInstall) return;
    void (async () => {
      const now = await read();
      const found = Object.entries(now).filter(([kind]) => !jobs.has(kind) && !runs[kind]);
      for (const [kind, run] of found) if (run.status === "installing") adopt(kind, run);
      void follow();
      const ended = found.filter(([kind, run]) => run.status === "installed" && kind !== "git");
      const rows: InstanceInfo[] = ended.length ? await answered(lastEngineCheck()) : [];
      for (const [kind, run] of ended) {
        const seen = rows.some((row) => row.driverKind === kind && row.snapshot.state === "available");
        if (!jobs.has(kind) && (run.signIn || !seen)) void end(kind, adopt(kind, run), run);
      }
    })().catch(() => {});
    // Git can come from elsewhere: then its failure is no news.
    const checkGit = () => {
      if (runs.git?.status !== "failed") return;
      void read().then((now) => { if (now.git?.status !== "failed" && !jobs.has("git")) forgetFirstInstall("git"); }, () => {});
    };
    checkGit();
    window.addEventListener("focus", checkGit);
    return () => window.removeEventListener("focus", checkGit);
  }, []);
  return useSyncExternalStore(subscribe, () => runs, () => runs);
}

/** Tests only. */
export function resetFirstInstalls() {
  jobs.clear();
  following = false;
  publish({});
}
