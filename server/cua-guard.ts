// The harness side of Windows host control: which Cua tools a bot sees, which
// calls are refused before they reach the driver, and which installed app each
// call touches so the per-app ask can run first.
import { CUA_TOOLS } from "./cua-tools.ts";

export const COMPUTER_CALL_ROUTE = "/api/internal/computer-call";

export type ToolResult = { content: { type: string; text?: string }[]; isError?: boolean; structuredContent?: unknown };

// a desktop app can override the background request while it starts, so only apps the person already opened are driven
export const COMPUTER_TOOLS = CUA_TOOLS.filter((tool) => tool.name !== "launch_app");

const NO_APP = new Set(["list_apps", "get_screen_size"]);
const SNAPSHOT_ID = /^s[0-9a-f]{8}$/;

export type GuardVerdict =
  | { refuse: string }
  | { app: null; args: Record<string, unknown> }
  | { pid?: number; token?: string; args: Record<string, unknown> };

/** One installed app is one executable: the grant key is its full path, never a basename two installs could share. */
export function appKey(exe: string): string {
  return exe.replace(/\//g, "\\").toLowerCase();
}

const handle = (value: unknown) => typeof value === "number" && Number.isInteger(value) && value > 0;

/** Refuses anything that could raise a window, move the pointer or reach past one app; what passes is rebuilt from the schema. */
export function guardCall(name: string, args: Record<string, unknown>): GuardVerdict {
  const tool = COMPUTER_TOOLS.find((candidate) => candidate.name === name);
  if (!tool) return { refuse: name === "launch_app" ? "Wink drives only apps that are already open: ask the person to open it" : `${name} is not available on this computer` };
  if (args.delivery_mode !== undefined && args.delivery_mode !== "background") {
    return { refuse: "Only background input is allowed: the user's window and pointer stay where they are" };
  }
  if (args.scope !== undefined && args.scope !== "window") return { refuse: "Only window scope is allowed: pass pid and window_id" };
  if (args.target !== undefined) return { refuse: "Pass pid and window_id instead of target" };
  const properties = (tool.inputSchema.properties ?? {}) as Record<string, unknown>;
  const known = Object.fromEntries(Object.entries(args).filter(([key]) => key in properties));
  if ("delivery_mode" in properties) known.delivery_mode = "background";
  if (NO_APP.has(name)) return { app: null, args: known };
  if (name === "list_windows" && args.pid === undefined) return { refuse: "Pass the app's pid: listing every window would show apps the person has not allowed" };
  if (name === "list_windows" && args.app !== undefined) return { refuse: "Pass the app's pid instead of a name" };
  if (known.window_id !== undefined && !handle(known.window_id)) return { refuse: "window_id must be a window handle from list_windows" };
  const token = typeof args.element_token === "string" ? args.element_token : undefined;
  if (args.pid !== undefined && !handle(args.pid)) return { refuse: "pid must be a process id" };
  const pid = args.pid as number | undefined;
  if (pid === undefined && !token) return { refuse: `${name} needs the app's pid` };
  return { ...(pid !== undefined && { pid }), ...(token && { token }), args: known };
}

export function refusal(text: string): ToolResult {
  return { content: [{ type: "text", text }], isError: true };
}

/** True when an answer names any process but the approved one, anywhere in its structured content. */
function foreignPid(value: unknown, pid: number): boolean {
  if (Array.isArray(value)) return value.some((item) => foreignPid(item, pid));
  if (!value || typeof value !== "object") return false;
  return Object.entries(value).some(([key, item]) => (key === "pid" && typeof item === "number" && item !== pid) || foreignPid(item, pid));
}

export type CuaDriver = { call: (name: string, args: Record<string, unknown>) => Promise<ToolResult> };

export type GuardDeps = {
  /** Resolves once the person has answered; true only for Allow or Just once. */
  askApp: (app: string) => Promise<boolean>;
  /** Starts the daemon on first need and returns a connected driver. */
  driver: () => Promise<CuaDriver>;
  /** The full image path of a running process, or null when it cannot be read. */
  processPath: (pid: number) => Promise<string | null>;
  /** The pid that owns a window handle, or null. */
  windowOwner: (windowId: number) => Promise<number | null>;
  /** False once the turn was stopped or replaced, so a call that waited does not go on. */
  live: () => boolean;
};

const STOPPED = "This turn was stopped, so the computer is closed";

export function createGuard(deps: GuardDeps) {
  const snapshots = new Map<string, { pid: number; windowId?: number }>();

  async function pidApp(pid: number | undefined, token: string | undefined): Promise<{ pid: number; app: string; windowId?: number } | string> {
    const snapshot = token ? snapshots.get(token.split(":")[0]!) : undefined;
    if (token && !snapshot) return "Read the window with get_window_state before using its element tokens";
    if (pid !== undefined && snapshot && snapshot.pid !== pid) return "That element token belongs to another app";
    const target = pid ?? snapshot!.pid;
    // read every call: a pid the system handed to another program must not ride the old app's grant
    const exe = await deps.processPath(target);
    if (!exe) return `No app this computer can name runs as pid ${target}`;
    return { pid: target, app: appKey(exe), ...(snapshot?.windowId !== undefined && { windowId: snapshot.windowId }) };
  }

  /** At dispatch: the pid still runs the approved app and the window is that process's own. */
  async function sameTarget(pid: number, app: string, windowId: number | undefined): Promise<string | null> {
    const [exe, owner] = await Promise.all([deps.processPath(pid), windowId === undefined ? pid : deps.windowOwner(windowId)]);
    if (!exe || appKey(exe) !== app) return `pid ${pid} no longer runs the app the person allowed`;
    if (owner !== pid) return "That window belongs to another app";
    return null;
  }

  return async function call(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    const verdict = guardCall(name, args);
    if ("refuse" in verdict) return refusal(verdict.refuse);
    let forward = verdict.args;
    let target: { pid: number; app: string; windowId?: number } | undefined;
    if (!("app" in verdict)) {
      const found = await pidApp(verdict.pid, verdict.token);
      if (typeof found === "string") return refusal(found);
      // no ask is opened for a turn that already ended
      if (!deps.live()) return refusal(STOPPED);
      if (!(await deps.askApp(found.app))) return refusal(`The user did not allow ${found.app}. Do not retry it this turn.`);
      target = found;
      forward = { ...forward, pid: found.pid };
    }
    if (!deps.live()) return refusal(STOPPED);
    const driver = await deps.driver();
    if (target) {
      const windowId = (forward.window_id as number | undefined) ?? target.windowId;
      const moved = await sameTarget(target.pid, target.app, windowId);
      if (moved) return refusal(moved);
    }
    if (!deps.live()) return refusal(STOPPED);
    const result = await driver.call(name, forward);
    if (target && foreignPid(result.structuredContent, target.pid)) return refusal("The answer named another app's windows, so Wink withheld it");
    const snapshot = (result.structuredContent as { snapshot_id?: unknown } | undefined)?.snapshot_id;
    if (name === "get_window_state" && target && typeof snapshot === "string" && SNAPSHOT_ID.test(snapshot)) {
      snapshots.set(snapshot, { pid: target.pid, ...(typeof forward.window_id === "number" && { windowId: forward.window_id }) });
    }
    return result;
  };
}
