import { z } from "zod";
import { terminalPaneCountsGrant, terminalReadGrant, terminalSendGrant } from "./terminal-grant.ts";
import { TERMINAL_KEYS } from "./terminal-keys.ts";
import { steadyNow } from "../shared/steady-time.ts";

export type TerminalBridgeAccess = { url: string; token: string };

const SNAPSHOT_FIELDS = ["screenText", "screenRuns", "recentText", "state", "sessionId", "generation", "engine", "modes", "cwd", "exited", "exitCode", "label", "panes"] as const;
const TERMINAL_SEND_MAX_BYTES = 4 * 1024;
// ESC covers kitty-mode keys like \x1b[99;5u (Ctrl+C); tab and newlines stay allowed.
const CONTROL_BYTES = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;

const terminalSendSchema = z.union([
  z.object({ sessionId: z.string().min(1), generation: z.number().int(), text: z.string(), paste: z.boolean().optional() }),
  z.object({ sessionId: z.string().min(1), generation: z.number().int(), key: z.enum(["up", "down", "enter", "esc", "clear"]) }),
]);

function snapshotBody(snapshot: Record<string, unknown>): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  for (const key of SNAPSHOT_FIELDS) if (snapshot[key] !== undefined) body[key] = snapshot[key];
  // Pane screens feed the MCP pane list only.
  if (Array.isArray(body.panes)) body.panes = body.panes.map(entry => {
    const { screenText: _screenText, ...pane } = entry ?? {};
    return pane;
  });
  return body;
}

const BOT_ID = /^[\w-]{1,128}$/;
const bridgeErrorSchema = z.object({ error: z.string().optional() }).catch({});
const bridgeSnapshotSchema = z.record(z.string(), z.unknown()).catch({});
const paneCountsSchema = z.object({
  scripts: z.record(z.string(), z.boolean()).optional(),
  working: z.record(z.string(), z.boolean()).optional(),
  sessions: z.record(z.string(), z.array(z.string().uuid())).optional(),
  counts: z.record(z.string(), z.number()).optional(),
  panes: z.record(z.string(), z.array(z.string())).optional(),
});

export type PaneCounts = { counts: Record<string, number>; panes: Record<string, string[]>; sessions?: Record<string, string[]>; scripts?: Record<string, boolean>; working?: Record<string, boolean> };

/** Drops anything the bridge did not prove is a live worker pane. Counts follow the label lists. */
export function acceptedPaneCounts(body: { counts?: Record<string, number>; panes?: Record<string, string[]> }): PaneCounts {
  const panes: Record<string, string[]> = {};
  const counts: Record<string, number> = {};
  for (const [botId, labels] of Object.entries(body.panes ?? {})) {
    if (!BOT_ID.test(botId) || labels.length < 1) continue;
    const names = labels.map((label) => label.slice(0, 40));
    panes[botId] = names;
    counts[botId] = names.length;
  }
  if (Object.keys(panes).length > 0) return { counts, panes };
  for (const [botId, count] of Object.entries(body.counts ?? {})) {
    const parsed = z.number().int().min(1).safeParse(count);
    if (!BOT_ID.test(botId) || !parsed.success) continue;
    counts[botId] = parsed.data;
  }
  return { counts, panes };
}

/** Read-only worker-pane counts for clients without the Electron preload. */
export async function terminalPaneCountsResponse(
  access: TerminalBridgeAccess | null,
  fetchImpl: typeof fetch = fetch,
): Promise<{ status: number; body: PaneCounts | { error: string } }> {
  if (!access) return { status: 503, body: { error: "terminal bridge unavailable" } };
  let res: Response;
  try {
    res = await fetchImpl(`${access.url}/v1/terminal/pane-counts`, {
      headers: { authorization: `Bearer ${terminalPaneCountsGrant(access.token)}` },
      signal: AbortSignal.timeout(5_000),
    });
  } catch {
    return { status: 502, body: { error: "terminal bridge unreachable" } };
  }
  if (!res.ok) return { status: 502, body: { error: `terminal bridge: HTTP ${res.status}` } };
  const parsed = paneCountsSchema.safeParse(await res.json().catch(() => ({})));
  if (!parsed.success) return { status: 502, body: { error: "terminal bridge: bad pane counts" } };
  const body = acceptedPaneCounts(parsed.data);
  if (parsed.data.scripts) body.scripts = parsed.data.scripts;
  if (parsed.data.working) body.working = parsed.data.working;
  if (parsed.data.sessions) body.sessions = parsed.data.sessions;
  return { status: 200, body };
}

/** Read-only terminal snapshot for clients without the Electron preload (remote browsers). */
export async function terminalSnapshotResponse(
  access: TerminalBridgeAccess | null,
  botId: string,
  sessionId?: string | null,
  fetchImpl: typeof fetch = fetch,
  options: { panesOnly?: boolean; viewed?: boolean } = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  if (!access) return { status: 503, body: { error: "terminal bridge unavailable" } };
  const params = new URLSearchParams();
  if (sessionId) params.set("sessionId", sessionId);
  if (options.panesOnly) params.set("panes", "1");
  // Someone has this terminal on their screen.
  if (options.viewed) params.set("viewed", "1");
  const qs = params.size ? `?${params}` : "";
  let res: Response;
  try {
    res = await fetchImpl(`${access.url}/v1/bots/${encodeURIComponent(botId)}/terminal${qs}`, {
      headers: { authorization: `Bearer ${terminalReadGrant(access.token, botId)}` },
      signal: AbortSignal.timeout(5_000),
    });
  } catch {
    return { status: 502, body: { error: "terminal bridge unreachable" } };
  }
  if (!res.ok) {
    const errorBody = bridgeErrorSchema.parse(await res.json().catch(() => ({})));
    if (res.status === 404 || /unknown terminal/i.test(errorBody.error ?? "")) {
      return { status: 404, body: { error: "Unknown terminal" } };
    }
    return { status: 502, body: { error: `terminal bridge: HTTP ${res.status}` } };
  }
  return { status: 200, body: snapshotBody(bridgeSnapshotSchema.parse(await res.json().catch(() => ({})))) };
}

const REMINDED = 4;
const finishedPanesSchema = z.object({ panes: z.array(z.object({ finished: z.boolean().optional(), label: z.string().nullish(), sessionId: z.string() })) });

/** One line naming the bot's finished helpers whose terminals are still open; empty when there are none or the bridge can't say. */
export async function finishedPanesNotice(access: TerminalBridgeAccess | null, botId: string, fetchImpl: typeof fetch = fetch): Promise<string> {
  // A desktop that is slow to answer must not hold up the reply.
  const quick: typeof fetch = (url, init) => fetchImpl(url, { ...init, signal: AbortSignal.timeout(1_000) });
  const answer = await terminalSnapshotResponse(access, botId, null, quick, { panesOnly: true }).catch(() => null);
  const parsed = finishedPanesSchema.safeParse(answer?.body);
  const names = parsed.success ? parsed.data.panes.filter((pane) => pane.finished).map((pane) => pane.label?.split("|")[0].trim().slice(0, 20) || pane.sessionId.slice(0, 8)) : [];
  if (!names.length) return "";
  const more = names.length > REMINDED ? ` and ${names.length - REMINDED} more` : "";
  return `Finished and still open: ${names.slice(0, REMINDED).join(", ")}${more}. Check their work, then close them with terminal_close.`;
}

/** Starts the bot's main shell on the desktop for a remote browser; answers its snapshot. */
export async function terminalStartResponse(
  access: TerminalBridgeAccess | null,
  botId: string,
  fetchImpl: typeof fetch = fetch,
): ReturnType<typeof terminalSnapshotResponse> {
  if (!access) return { status: 503, body: { error: "terminal bridge unavailable" } };
  let res: Response;
  try {
    // A cold Windows shell can take most of the host's 15 s readiness window.
    res = await fetchImpl(`${access.url}/v1/bots/${encodeURIComponent(botId)}/terminal/main`, {
      method: "POST",
      headers: { authorization: `Bearer ${terminalReadGrant(access.token, botId)}` },
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    return { status: 502, body: { error: "terminal bridge unreachable" } };
  }
  if (!res.ok) {
    const errorBody = bridgeErrorSchema.parse(await res.json().catch(() => ({})));
    return { status: 502, body: { error: errorBody.error ?? `terminal bridge: HTTP ${res.status}` } };
  }
  return { status: 200, body: snapshotBody(bridgeSnapshotSchema.parse(await res.json().catch(() => ({})))) };
}

const entered = new Map<string, { submittedAt: number; answeredAt: number }>();

/** When the pane's own process pressed Enter for the line a remote browser sent at `clickedAt`. */
export function takeEntered(botId: string, sessionId: string, clickedAt: number): number | undefined {
  const key = `${botId}\0${sessionId}`;
  const sent = entered.get(key);
  entered.delete(key);
  // An older line's, whose follow-up never came, says nothing of this one.
  return sent && sent.answeredAt >= clickedAt ? sent.submittedAt : undefined;
}

/** Sends a line from a remote browser with a send-only grant; answers the post-send snapshot. */
export async function terminalSendResponse(
  access: TerminalBridgeAccess | null,
  botId: string,
  input: unknown,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const parsed = terminalSendSchema.safeParse(input);
  if (!parsed.success) return { status: 400, body: { error: "sessionId, generation and text or key are required" } };
  const { sessionId, generation } = parsed.data;
  let line;
  if ("key" in parsed.data) {
    line = { text: TERMINAL_KEYS[parsed.data.key] };
  } else {
    const { text, paste } = parsed.data;
    if (Buffer.byteLength(text, "utf8") > TERMINAL_SEND_MAX_BYTES) {
      return { status: 400, body: { error: `terminal input is capped at ${TERMINAL_SEND_MAX_BYTES / 1024}KB` } };
    }
    if (text.includes("\x03")) return { status: 400, body: { error: "Ctrl+C is not allowed" } };
    if (CONTROL_BYTES.test(text)) return { status: 400, body: { error: "control characters are not allowed" } };
    // Framed only after validation, so a sender can never supply its own ESC.
    const body = paste ? text : text.replace(/[\r\n]+$/, "");
    line = body && (paste || body !== text) ? { text: body, paste, enter: true } : { text };
  }
  if (!access) return { status: 503, body: { error: "terminal bridge unavailable" } };
  let res: Response;
  try {
    res = await fetchImpl(`${access.url}/v1/bots/${encodeURIComponent(botId)}/terminal/send`, {
      method: "POST",
      headers: { authorization: `Bearer ${terminalSendGrant(access.token, botId)}`, "content-type": "application/json" },
      body: JSON.stringify({ sessionId, generation, ...line }),
      // The pane types one line after the other.
      signal: AbortSignal.any([AbortSignal.timeout(30_000), ...(signal ? [signal] : [])]),
    });
  } catch {
    return { status: 502, body: { error: "terminal bridge unreachable" } };
  }
  const answer = bridgeSnapshotSchema.parse(await res.json().catch(() => ({})));
  if (!res.ok) {
    const { error } = bridgeErrorSchema.parse(answer);
    if (res.status === 404 || /unknown terminal/i.test(error ?? "")) return { status: 404, body: { error: "Unknown terminal" } };
    if (res.status === 409) return { status: 409, body: { error: error ?? "Terminal session is stale" } };
    return { status: 502, body: { error: `terminal bridge: HTTP ${res.status}` } };
  }
  if (answer.undrawn) return { status: 504, body: { error: "Enter was pressed, the screen does not show yet that the program took the line" } };
  const at = z.number().safeParse(answer.submittedAt);
  if (at.success && "enter" in line) entered.set(`${botId}\0${sessionId}`, { submittedAt: at.data, answeredAt: steadyNow() });
  return { status: 200, body: snapshotBody(answer) };
}

/** A pane's terminal label, if the desktop bridge knows one. */
export async function paneLabel(
  access: TerminalBridgeAccess | null,
  botId: string,
  paneId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string | null> {
  if (!access) return null;
  try {
    const res = await fetchImpl(`${access.url}/v1/bots/${encodeURIComponent(botId)}/terminal`, {
      headers: { authorization: `Bearer ${terminalReadGrant(access.token, botId)}` },
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) return null;
    const body = (await res.json().catch(() => ({}))) as { panes?: Array<{ sessionId?: string; label?: string | null }> };
    return body.panes?.find((pane) => pane.sessionId === paneId)?.label ?? null;
  } catch {
    return null;
  }
}

const openPanesSchema = z.object({ panes: z.array(z.object({ sessionId: z.string(), exited: z.boolean().optional() }).passthrough()) });

/** Whether this bot's pane is still open with a running shell; false when the bridge can't say. */
export async function paneOpen(
  access: TerminalBridgeAccess | null,
  botId: string,
  paneId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  if (!access) return false;
  try {
    const res = await fetchImpl(`${access.url}/v1/bots/${encodeURIComponent(botId)}/terminal?panes=1`, {
      headers: { authorization: `Bearer ${terminalReadGrant(access.token, botId)}` },
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) return false;
    const parsed = openPanesSchema.safeParse(await res.json().catch(() => ({})));
    return parsed.success && parsed.data.panes.some((pane) => pane.sessionId === paneId && pane.exited !== true);
  } catch {
    return false;
  }
}

const closedPanesSchema = z.object({ closedPanes: z.array(z.string()) });

/** Panes the bot closed with terminal_close; null when the bridge can't say. User closes are never listed. */
export async function botClosedPanes(
  access: TerminalBridgeAccess | null,
  botId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string[] | null> {
  if (!access) return null;
  try {
    const res = await fetchImpl(`${access.url}/v1/bots/${encodeURIComponent(botId)}/terminal`, {
      headers: { authorization: `Bearer ${terminalReadGrant(access.token, botId)}` },
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) return null;
    const parsed = closedPanesSchema.safeParse(await res.json().catch(() => ({})));
    return parsed.success ? parsed.data.closedPanes : null;
  } catch {
    return null;
  }
}

export async function raisePaneAttention(
  access: TerminalBridgeAccess | null,
  botId: string,
  sessionId: string,
  kind?: "report" | "auto" | "stall",
  text?: string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  if (!access) return;
  try {
    // The kind lets the pane's stall watch tell a final report from a passing note.
    await fetchImpl(`${access.url}/v1/bots/${encodeURIComponent(botId)}/terminal/attention`, {
      method: "POST",
      headers: { authorization: `Bearer ${terminalReadGrant(access.token, botId)}`, "content-type": "application/json" },
      body: JSON.stringify({ sessionId, kind, text }),
      signal: AbortSignal.timeout(5_000),
    });
  } catch {}
}

export async function closeBotPane(access: TerminalBridgeAccess | null, botId: string, sessionId: string, fetchImpl: typeof fetch = fetch): Promise<void> {
  if (!access) return;
  try {
    await fetchImpl(`${access.url}/v1/bots/${encodeURIComponent(botId)}/terminal/close`, {
      method: "POST",
      headers: { authorization: `Bearer ${terminalReadGrant(access.token, botId)}`, "content-type": "application/json" },
      body: JSON.stringify({ sessionId }),
      signal: AbortSignal.timeout(5_000),
    });
  } catch {}
}
