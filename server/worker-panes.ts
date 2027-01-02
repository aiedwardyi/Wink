import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { paneActivity } from "../shared/helper-job.ts";

import { isInstanceId } from "./accounts.ts";
import { terminalPaneCountsGrant } from "./terminal-grant.ts";
import type { TerminalBridgeAccess } from "./terminal-snapshot.ts";

const savedWorker = { engine: z.enum(["claude", "codex", "grok"]), accountId: z.string().refine(isInstanceId), accountGeneration: z.number().int().nonnegative(),
  template: z.object({ executable: z.string().max(32), args: z.array(z.string().max(64 * 1024)).max(1024) }), forkOf: z.string().uuid().optional() };
const paneSchema = z.object({
  mode: z.literal("pane"), botId: z.string(), paneId: z.string().uuid(), caller: z.string().optional(),
  recoveredFrom: z.string().optional(), opening: z.boolean().optional(),
  activity: paneActivity.optional(), probe: z.literal(true).optional(), card: z.string().optional(), cwd: z.string().optional(),
});
export type PaneRequest = z.infer<typeof paneSchema>;
const openPanesSchema = z.object({ mode: z.literal("panes"), at: z.number().int().nonnegative(), open: z.array(z.string()), held: z.array(z.string()).optional() });
export type OpenPanes = z.infer<typeof openPanesSchema>;

const inputSchema = z.object({
  threadId: z.string().optional(),
  botId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/), label: z.string().max(40).optional(),
  command: z.string().max(64 * 1024), environment: z.record(z.string(), z.string()), mode: z.literal("send").optional(), unrouted: z.literal(true).optional(), wait: z.literal(true).optional(),
  resume: z.object({ ...savedWorker, nativeId: z.string().uuid(), movable: z.literal(true).optional(),
    unrouted: z.literal(true).optional(), blocked: z.string().max(2000).optional(), asked: z.string().max(2000).optional() }).optional(),
  move: z.object({ ...savedWorker, engine: savedWorker.engine.or(z.literal("agy")), nativeId: z.string().uuid().nullable(), auto: z.boolean().optional(), model: z.string().nullable(),
    transcriptPath: z.string().max(4096).nullish(), left: z.object({ at: z.number(), ids: z.array(z.string()) }).optional(), fresh: z.literal(true).optional() }).optional(),
});
const countSchema = z.object({ count: z.number().int().nonnegative(), unknown: z.number().int().nonnegative(), generations: z.record(z.string(), z.number().int().nonnegative()) });
const runsSchema = z.object({ runs: z.array(z.object({
  botId: z.string().regex(/^[\w-]{1,128}$/), paneId: z.string().min(1).max(128), label: z.string().max(40).nullable(),
  engine: z.string().regex(/^\w{1,32}$/), accountId: z.string().refine(isInstanceId),
  accountGeneration: z.number().int().nonnegative(), state: z.enum(["busy", "idle", "limit", "starting"]),
})) });

export type WorkerMove = NonNullable<z.infer<typeof inputSchema>["move"]>;
export type WorkerRun = z.infer<typeof runsSchema>["runs"][number];
export type WorkerRuns = { known: true; runs: WorkerRun[] } | { known: false; reason: "no-host" | "old-host" | "error" | "timeout" };

export async function liveWorkerRuns(access: TerminalBridgeAccess | null, filter: { botId?: string; engine?: string } = {}, timeoutMs = 5_000, fetchImpl: typeof fetch = fetch): Promise<WorkerRuns> {
  if (!access) return { known: false, reason: "no-host" };
  const query = new URLSearchParams();
  if (filter.botId !== undefined) query.set("botId", filter.botId);
  if (filter.engine !== undefined) query.set("engine", filter.engine);
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    const response = await fetchImpl(`${access.url}/v1/terminal/account-runs${query.size ? `?${query}` : ""}`, {
      headers: { authorization: `Bearer ${terminalPaneCountsGrant(access.token)}` }, redirect: "error", signal,
    });
    if (response.status === 404) return { known: false, reason: "old-host" };
    if (!response.ok) return { known: false, reason: "error" };
    const parsed = runsSchema.safeParse(await response.json());
    if (parsed.success) return { known: true, runs: parsed.data.runs };
  } catch {
    if (signal.aborted) return { known: false, reason: "timeout" };
  }
  return { known: false, reason: "error" };
}

type CardCheck = (bot: string, thread: string | undefined, command: string, cwd?: string) => Promise<{ hold?: string; note?: string }>;

export async function workerLaunchResponse<T>(access: TerminalBridgeAccess | null, token: unknown, input: unknown, prepare: (input: z.infer<typeof inputSchema>) => Promise<T>, claim?: (request: PaneRequest) => string | undefined, started?: (panes: OpenPanes) => Promise<void>, check?: CardCheck) {
  if (typeof token !== "string" || !access) return { status: 401, body: { error: "Unauthorized worker launch" } };
  const received = Buffer.from(token);
  const expected = Buffer.from(access.token);
  if (received.length !== expected.length || !timingSafeEqual(received, expected)) return { status: 401, body: { error: "Unauthorized worker launch" } };
  const pane = paneSchema.safeParse(input);
  if (pane.success && claim) {
    try {
      const { botId, card, cwd } = pane.data;
      const threadId = claim(pane.data);
      const result = card && check ? await check(botId, threadId, card, cwd) : {};
      return { status: 200, body: { launch: { kind: "pane" as const, threadId, ...result } } };
    } catch (error) {
      return { status: 409, body: { error: error instanceof Error ? error.message : "Terminal unavailable" } };
    }
  }
  const panes = openPanesSchema.safeParse(input);
  if (panes.success && started) {
    await started(panes.data);
    return { status: 200, body: { launch: null } };
  }
  const parsed = inputSchema.safeParse(input);
  if (!parsed.success) return { status: 400, body: { error: "Invalid worker launch" } };
  try {
    return { status: 200, body: { launch: await prepare(parsed.data) } };
  } catch (error) {
    return { status: 409, body: { error: error instanceof Error ? error.message : "Worker launch was refused" } };
  }
}

/** `working` leaves out helpers that are open but idle; a host that does not know the filter counts every open one. */
export async function livePanesForAccount(access: TerminalBridgeAccess | null, accountId: string, engine: string, fetchImpl: typeof fetch = fetch, working = false) {
  // Bot panes open only through the bridge: without one, as in the browser-only launch, there are none.
  if (!access) return { count: 0, unknown: 0, generations: {} };
  if (!isInstanceId(accountId) || !isInstanceId(engine)) return null;
  try {
    const response = await fetchImpl(`${access.url}/v1/terminal/account-panes?accountId=${encodeURIComponent(accountId)}&engine=${encodeURIComponent(engine)}${working ? "&working=1" : ""}`, {
      headers: { authorization: `Bearer ${terminalPaneCountsGrant(access.token)}` }, redirect: "error", signal: AbortSignal.timeout(5_000),
    });
    const parsed = countSchema.safeParse(await response.json());
    if (response.ok && parsed.success) return parsed.data;
  } catch {}
  return null;
}

export async function enableWorkerAccounts(access: TerminalBridgeAccess | null, fetchImpl: typeof fetch = fetch) {
  if (!access) return;
  const response = await fetchImpl(`${access.url}/v1/terminal/worker-accounts`, {
    method: "POST", headers: { authorization: `Bearer ${access.token}` }, redirect: "error", signal: AbortSignal.timeout(5_000),
  });
  if (!response.ok || !z.object({ enabled: z.literal(true) }).safeParse(await response.json()).success) throw new Error("Worker account routing is unavailable");
}
