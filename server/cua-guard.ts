// The harness side of Windows host control: which Cua tools a bot sees, which
// calls are refused before they reach the driver, and which installed app each
// call touches so the per-app ask can run first.
import { CUA_TOOLS } from "./cua-tools.ts";

export const COMPUTER_CALL_ROUTE = "/api/internal/computer-call";

export type ToolResult = { content: { type: string; text?: string }[]; isError?: boolean; structuredContent?: unknown };

const NO_APP = new Set(["list_apps", "get_screen_size"]);
const PACKAGED = ["name", "aumid", "bundle_id", "launch_path"] as const;
const SNAPSHOT_ID = /^s[0-9a-f]{8}$/;

export type GuardVerdict =
  | { refuse: string }
  | { app: null; args: Record<string, unknown> }
  | { launch: string; args: Record<string, unknown> }
  | { pid?: number; token?: string; args: Record<string, unknown> };

/** One installed app is one executable: the grant key is its full path, never a basename two installs could share. */
export function appKey(exe: string): string {
  return exe.replace(/\//g, "\\").toLowerCase();
}

/** Refuses anything that could raise a window, move the pointer or reach past one app; what passes is rebuilt from the schema. */
export function guardCall(name: string, args: Record<string, unknown>): GuardVerdict {
  const tool = CUA_TOOLS.find((candidate) => candidate.name === name);
  if (!tool) return { refuse: `${name} is not available on this computer` };
  if (args.delivery_mode !== undefined && args.delivery_mode !== "background") {
    return { refuse: "Only background input is allowed: the user's window and pointer stay where they are" };
  }
  if (args.scope !== undefined && args.scope !== "window") return { refuse: "Only window scope is allowed: pass pid and window_id" };
  if (args.target !== undefined) return { refuse: "Pass pid and window_id instead of target" };
  const properties = (tool.inputSchema.properties ?? {}) as Record<string, unknown>;
  const known = Object.fromEntries(Object.entries(args).filter(([key]) => key in properties));
  if ("delivery_mode" in properties) known.delivery_mode = "background";
  if (NO_APP.has(name)) return { app: null, args: known };
  if (name === "launch_app") {
    if (args.urls !== undefined) return { refuse: "launch_app cannot open URLs here" };
    // packaged activation is best effort about staying in the background, so only a desktop .exe launches
    if (PACKAGED.some((key) => args[key] !== undefined)) return { refuse: "Launch by path: the full path to the app's .exe from list_apps. Packaged apps cannot be kept in the background" };
    if (typeof args.path !== "string" || !args.path.trim()) return { refuse: "launch_app needs the full path to the app's .exe" };
    const { additional_arguments, session } = known;
    return { launch: args.path, args: { ...(additional_arguments !== undefined && { additional_arguments }), ...(session !== undefined && { session }), start_minimized: true } };
  }
  if (name === "list_windows" && args.pid === undefined) return { refuse: "Pass the app's pid: listing every window would show apps the person has not allowed" };
  if (name === "list_windows" && args.app !== undefined) return { refuse: "Pass the app's pid instead of a name" };
  const token = typeof args.element_token === "string" ? args.element_token : undefined;
  if (args.pid !== undefined && !(typeof args.pid === "number" && Number.isInteger(args.pid) && args.pid > 0)) return { refuse: "pid must be a process id" };
  const pid = args.pid as number | undefined;
  if (pid === undefined && !token) return { refuse: `${name} needs the app's pid` };
  return { ...(pid !== undefined && { pid }), ...(token && { token }), args: known };
}

export function refusal(text: string): ToolResult {
  return { content: [{ type: "text", text }], isError: true };
}

export type CuaDriver = { call: (name: string, args: Record<string, unknown>) => Promise<ToolResult> };

export type GuardDeps = {
  /** Resolves once the person has answered; true only for Allow or Just once. */
  askApp: (app: string) => Promise<boolean>;
  /** Starts the daemon on first need and returns a connected driver. */
  driver: () => Promise<CuaDriver>;
  /** The full image path of a running process, or null when it cannot be read. */
  processPath: (pid: number) => Promise<string | null>;
  /** The full path of a desktop .exe this PC can launch in the background, or null. */
  exePath: (path: string) => string | null;
  /** False once the turn was stopped, so a call that waited does not go on. */
  live: () => boolean;
};

const STOPPED = "This turn was stopped, so the computer is closed";

export function createGuard(deps: GuardDeps) {
  const snapshotPids = new Map<string, number>();

  async function pidApp(pid: number | undefined, token: string | undefined): Promise<{ pid: number; app: string } | string> {
    const tokenPid = token ? snapshotPids.get(token.split(":")[0]!) : undefined;
    if (token && tokenPid === undefined) return "Read the window with get_window_state before using its element tokens";
    if (pid !== undefined && tokenPid !== undefined && tokenPid !== pid) return "That element token belongs to another app";
    const target = pid ?? tokenPid!;
    // read every call: a pid the system handed to another program must not ride the old app's grant
    const exe = await deps.processPath(target);
    if (!exe) return `No app this computer can name runs as pid ${target}`;
    return { pid: target, app: appKey(exe) };
  }

  return async function call(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    const verdict = guardCall(name, args);
    if ("refuse" in verdict) return refusal(verdict.refuse);
    let forward = verdict.args;
    let pid: number | undefined;
    if ("launch" in verdict) {
      const exe = deps.exePath(verdict.launch);
      if (!exe) return refusal("Launch by the full path to an installed desktop .exe. Packaged apps cannot be kept in the background");
      if (!(await deps.askApp(appKey(exe)))) return refusal(`The user did not allow ${exe}. Do not retry it this turn.`);
      forward = { ...forward, path: exe };
    } else if (!("app" in verdict)) {
      const target = await pidApp(verdict.pid, verdict.token);
      if (typeof target === "string") return refusal(target);
      if (!(await deps.askApp(target.app))) return refusal(`The user did not allow ${target.app}. Do not retry it this turn.`);
      pid = target.pid;
      forward = { ...forward, pid };
    }
    if (!deps.live()) return refusal(STOPPED);
    const driver = await deps.driver();
    if (!deps.live()) return refusal(STOPPED);
    const result = await driver.call(name, forward);
    const snapshot = (result.structuredContent as { snapshot_id?: unknown } | undefined)?.snapshot_id;
    if (name === "get_window_state" && pid !== undefined && typeof snapshot === "string" && SNAPSHOT_ID.test(snapshot)) snapshotPids.set(snapshot, pid);
    return result;
  };
}
