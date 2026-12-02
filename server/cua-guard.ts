// The harness side of Windows host control: which Cua tools a bot sees, which
// calls are refused before they reach the driver, and which app each call
// touches so the per-app ask can run first.
import { CUA_TOOLS } from "./cua-tools.ts";

export type ToolResult = { content: { type: string; text?: string }[]; isError?: boolean; structuredContent?: unknown };

const NO_APP = new Set(["list_apps", "list_windows", "get_screen_size"]);

export type GuardVerdict =
  | { refuse: string }
  | { app: null }
  | { app: { pid: number; token?: string } | { token: string } | { launch: string; label: string } };

export function appKey(label: string): string {
  return (label.split(/[\\/]/).pop() ?? label).replace(/\.exe$/i, "").trim().toLowerCase();
}

/** Refuses anything that could raise a window, move the pointer or reach past one app. */
export function guardCall(name: string, args: Record<string, unknown>): GuardVerdict {
  if (!CUA_TOOLS.some((tool) => tool.name === name)) return { refuse: `${name} is not available on this computer` };
  if (args.delivery_mode !== undefined && args.delivery_mode !== "background") {
    return { refuse: "Only background input is allowed: the user's window and pointer stay where they are" };
  }
  if (args.scope !== undefined && args.scope !== "window") return { refuse: "Only window scope is allowed: pass pid and window_id" };
  if (args.target !== undefined) return { refuse: "Pass pid and window_id instead of target" };
  if (NO_APP.has(name)) return { app: null };
  if (name === "launch_app") {
    if (args.urls !== undefined) return { refuse: "launch_app cannot open URLs here" };
    const named = [args.name, args.aumid, args.bundle_id, args.path, args.launch_path].find((value) => typeof value === "string" && value.trim());
    if (typeof named !== "string") return { refuse: "launch_app needs name or path" };
    return { app: { launch: appKey(named), label: named } };
  }
  const token = typeof args.element_token === "string" ? args.element_token : undefined;
  if (typeof args.pid === "number" && Number.isInteger(args.pid)) return { app: { pid: args.pid, ...(token && { token }) } };
  if (token) return { app: { token } };
  return { refuse: `${name} needs the app's pid` };
}

export function refusal(text: string): ToolResult {
  return { content: [{ type: "text", text }], isError: true };
}

export type GuardDeps = {
  /** Resolves once the person has answered; true only for Allow or Just once. */
  askApp: (app: string, label: string) => Promise<boolean>;
  /** Starts the daemon on first need and returns a connected driver. */
  driver: () => Promise<{ call: (name: string, args: Record<string, unknown>) => Promise<ToolResult> }>;
  /** The running app a pid belongs to, or null when no such process exists. */
  appForPid: (pid: number) => Promise<string | null>;
};

export function createGuard(deps: GuardDeps) {
  const pidApps = new Map<number, string>();
  const snapshotPids = new Map<string, number>();

  async function target(app: Exclude<Extract<GuardVerdict, { app: unknown }>["app"], null>): Promise<{ key: string; label: string } | string> {
    if ("launch" in app) return { key: app.launch, label: app.label };
    const tokenPid = app.token ? snapshotPids.get(app.token.split(":")[0]!) : undefined;
    if (app.token && tokenPid === undefined) return "Read the window with get_window_state before using its element tokens";
    if ("pid" in app && tokenPid !== undefined && tokenPid !== app.pid) return "That element token belongs to another app";
    const pid = "pid" in app ? app.pid : tokenPid!;
    const known = pidApps.get(pid) ?? (await deps.appForPid(pid));
    if (!known) return `No running app has pid ${pid}`;
    pidApps.set(pid, known);
    return { key: known, label: known };
  }

  function learn(name: string, result: ToolResult, app: { key: string } | null, args: Record<string, unknown>) {
    const raw = JSON.stringify(result.structuredContent ?? result.content ?? "");
    if (name === "launch_app" && app) {
      const pid = Number(/"pid"\s*:\s*(\d+)/.exec(raw)?.[1]);
      if (pid) pidApps.set(pid, app.key);
    }
    if (name === "get_window_state" && typeof args.pid === "number") {
      for (const match of raw.matchAll(/\b(s[0-9a-f]{8})\b/g)) snapshotPids.set(match[1]!, args.pid);
    }
  }

  return async function call(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    const verdict = guardCall(name, args);
    if ("refuse" in verdict) return refusal(verdict.refuse);
    let app: { key: string; label: string } | null = null;
    if (verdict.app) {
      const resolved = await target(verdict.app);
      if (typeof resolved === "string") return refusal(resolved);
      app = resolved;
      if (!(await deps.askApp(app.key, app.label))) return refusal(`The user did not allow ${app.label}. Do not retry it this turn.`);
    }
    const result = await (await deps.driver()).call(name, args);
    learn(name, result, app, args);
    return result;
  };
}
