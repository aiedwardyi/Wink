// Phone open timings (src/lib/cold-open-timing.ts), kept on this PC only and never synced.
import { mkdirSync, readFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { join } from "node:path";
import { z } from "zod";

import { writeFileAtomic } from "./atomic.ts";
import { loopStallsDuring } from "./loop-stalls.ts";
import { startupTiming } from "./startup-timing.ts";

export const COLD_OPEN_FILE = join("diag", "cold-open.jsonl");
export const COLD_OPEN_MAX_BYTES = 8 * 1024;
export const COLD_OPEN_KEEP = 200;

// The phone sends these names (src/lib/cold-open-timing.ts) on its first bots and stream requests.
const COLD_OPEN_HEADER = "x-cold-open";
const COLD_OPEN_QUERY = "coldOpen";
const OPEN_ID = /^[0-9a-f]{16}$/;
const OPEN_IDS_KEPT = 32;
const SERVER_START = new Date(Date.now() - process.uptime() * 1000).toISOString();

const ms = z.number().finite();
const size = z.number().int().nonnegative();
const request = z.object({ start: ms, end: ms, transferSize: size, encodedBodySize: size }).strict();
const botsRequest = z
  .object({
    start: ms,
    end: ms,
    transferSize: size,
    encodedBodySize: size,
    connectStart: ms.optional(),
    connectEnd: ms.optional(),
    requestStart: ms.optional(),
    responseStart: ms.optional(),
    decodedBodySize: size.optional(),
    nextHopProtocol: z.string().max(16).optional(),
  })
  .strict();
const sse = z.object({ created: ms, open: ms.optional(), errors: size, lastError: ms.optional() }).strict();
const cache = z.object({ hit: z.boolean(), paint: ms.optional() }).strict();
const terminal = z
  .object({ tap: ms, fetchStart: ms.optional(), read: botsRequest.optional(), paint: ms.optional(), sinceResume: ms.optional(), start: z.enum(["cold", "starting", "held", "reopen", "mounted"]).optional() })
  .strict();
const server = z.object({ botsMs: ms, sseClients: size, uptimeS: size }).partial().strict();
const nav = z
  .object({
    fetchStart: ms,
    connectStart: ms,
    connectEnd: ms,
    secureConnectionStart: ms,
    requestStart: ms,
    responseStart: ms,
    responseEnd: ms,
    domInteractive: ms,
    domContentLoadedEventEnd: ms,
  })
  .partial()
  .strict();

const coldOpenRecordSchema = z
  .object({
    desktop: z.literal(true).optional(),
    openId: z.string().regex(OPEN_ID).optional(),
    label: z.enum(["notification", "open", "warm", "resume", "terminal"]),
    t0: ms.optional(),
    hiddenMs: ms.optional(),
    nav: nav.optional(),
    firstPaint: ms.optional(),
    firstContentfulPaint: ms.optional(),
    mount: ms.optional(),
    sseOpen: ms.optional(),
    hello: ms.optional(),
    sse: sse.optional(),
    bots: botsRequest.optional(),
    ping: botsRequest.optional(),
    pingMissing: z.enum(["none", "cut"]).optional(),
    taskSwitch: request.optional(),
    cache: cache.optional(),
    terminal: terminal.optional(),
    server: server.optional(),
    chatPaint: ms.optional(),
    jsCached: z.boolean().optional(),
    cssCached: z.boolean().optional(),
    navigationType: z.enum(["navigate", "reload", "back_forward", "prerender"]).optional(),
    displayMode: z.enum(["standalone", "browser"]),
    visibility: z.string().max(16),
    build: z.string().max(128).optional(),
    serverStart: z.string().max(32).optional(),
    userAgent: z.string().max(512),
  })
  .strict();

/** How the record reached this PC, from the request's socket and Host, never from the page. */
export type ColdOpenVia = "relay" | "tailnet" | "local";

type Received = { status: 200 } | { status: 400 | 413; error: string };
type OpenTimings = z.infer<typeof server>;

// A page's first bots and stream requests land before its record does.
const opens = new Map<string, OpenTimings>();

function noteOpen(id: string, timings: OpenTimings) {
  const merged = { ...opens.get(id), ...timings };
  opens.delete(id);
  opens.set(id, merged);
  if (opens.size > OPEN_IDS_KEPT) opens.delete(opens.keys().next().value!);
}

function openId(value: unknown): string | undefined {
  return typeof value === "string" && OPEN_ID.test(value) ? value : undefined;
}

export function traceOpenBots(req: Pick<IncomingMessage, "headers">, res: { once: (event: "finish", listener: () => void) => unknown }) {
  const id = openId(req.headers[COLD_OPEN_HEADER]);
  if (!id) return;
  const arrived = performance.now();
  res.once("finish", () => noteOpen(id, { botsMs: Math.round(performance.now() - arrived) }));
}

export function traceOpenSse(url: URL, sseClients: number) {
  const id = openId(url.searchParams.get(COLD_OPEN_QUERY));
  if (id) noteOpen(id, { sseClients });
}

async function readCapped(body: AsyncIterable<Buffer>): Promise<string | null> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  // Keep draining past the cap so the 413 still reaches the phone.
  for await (const chunk of body) {
    bytes += chunk.length;
    if (bytes <= COLD_OPEN_MAX_BYTES) chunks.push(chunk);
  }
  return bytes > COLD_OPEN_MAX_BYTES ? null : Buffer.concat(chunks).toString("utf8");
}

// One line per open chat a window left (src/lib/chat-switch-diag.ts), so a switch nobody asked for names its path.
const chatSwitchSchema = z
  .object({
    from: z.string().max(128),
    to: z.string().max(128),
    action: z.string().max(40),
    event: z.string().max(40).optional(),
    trusted: z.boolean().optional(),
    active: z.boolean().optional(),
    caller: z.array(z.string().max(200)).max(8).optional(),
    handAt: z.number().int().nonnegative().optional(),
    queueMs: z.number().int().nonnegative().optional(),
    foregroundMs: z.number().int().optional(),
    down: z.string().max(128).optional(),
    up: z.string().max(128).optional(),
    movedPx: z.number().int().nonnegative().optional(),
    typedAfterMs: z.number().int().min(0).max(60_000).optional(),
    focused: z.boolean(),
    visibility: z.string().max(16),
    desktop: z.boolean(),
    userAgent: z.string().max(512),
  })
  .strict();

// One line per run of dead chat taps on a phone (watchDeadTaps in src/lib/chat-switch-diag.ts).
const deadTapsSchema = z
  .object({
    kind: z.literal("dead-taps"),
    taps: z.number().int().min(0).max(100),
    hit: z.string().max(120),
    path: z.array(z.string().max(120)).max(10),
    target: z.string().max(120),
    targetPath: z.array(z.string().max(120)).max(10),
    onTarget: z.boolean(),
    prevented: z.array(z.string().max(16)).max(4),
    active: z.string().max(120),
    stage: z.string().max(200),
    stageBox: z.string().max(200),
    pages: z.array(z.string().max(200)).max(4),
    stack: z.array(z.string().max(120)).max(6),
    rider: z.string().max(200),
    idle: z.string().max(16),
    held: z.array(z.string().max(120)).max(10),
    back: z.number().int().min(0).max(1000),
    viewport: z.string().max(60),
    build: z.string().max(80),
    sinceSwitch: z.number().int(),
    focused: z.boolean(),
    visibility: z.string().max(16),
    userAgent: z.string().max(512),
  })
  .strict();

// Back or leaving the app after taps that opened and closed nothing (watchDeadTaps in src/lib/chat-switch-diag.ts); logged under [dead-taps].
const shotSchema = z
  .object({ back: z.number().int().min(0).max(1000), view: z.string().max(120), layers: z.array(z.string().max(120)).max(8), active: z.string().max(120) })
  .strict();
const backUnfreezeSchema = z
  .object({
    kind: z.literal("back-unfreeze"),
    cause: z.enum(["back", "hidden"]),
    closing: z.array(z.string().max(120)).max(8),
    taps: z.array(z.object({ ago: z.number().int(), clicked: z.boolean(), target: z.string().max(120), hit: z.string().max(120), path: z.array(z.string().max(120)).max(6) }).strict()).min(1).max(8),
    before: shotSchema,
    after: shotSchema,
    viewport: z.string().max(60),
    build: z.string().max(80),
    sinceSwitch: z.number().int(),
    focused: z.boolean(),
    visibility: z.string().max(16),
    userAgent: z.string().max(512),
  })
  .strict();

async function readJson(req: AsyncIterable<Buffer>): Promise<{ body: unknown } | Exclude<Received, { status: 200 }>> {
  const text = await readCapped(req);
  if (text === null) return { status: 413, error: "body too large" };
  try {
    return { body: JSON.parse(text) };
  } catch {
    return { status: 400, error: "invalid JSON body" };
  }
}

export async function receiveChatSwitch(req: AsyncIterable<Buffer>, log: (line: string) => void = console.log): Promise<Received> {
  const read = await readJson(req);
  if ("error" in read) return read;
  const parsed = chatSwitchSchema.safeParse(read.body);
  if (parsed.success) {
    const kind = parsed.data.typedAfterMs === undefined ? "chat-switch" : "typed-after-switch";
    log(`[${kind}] ${JSON.stringify(parsed.data)}`);
    return { status: 200 };
  }
  const dead = deadTapsSchema.safeParse(read.body);
  const unfreeze = dead.success ? dead : backUnfreezeSchema.safeParse(read.body);
  if (!unfreeze.success) return { status: 400, error: "invalid chat switch" };
  log(`[dead-taps] ${JSON.stringify(unfreeze.data)}`);
  return { status: 200 };
}

export async function receiveColdOpen(req: AsyncIterable<Buffer>, dataDir: string, via: ColdOpenVia, now = Date.now()): Promise<Received> {
  const read = await readJson(req);
  if ("error" in read) return read;
  const parsed = coldOpenRecordSchema.safeParse(read.body);
  if (!parsed.success) return { status: 400, error: "invalid cold-open record" };
  if (parsed.data.desktop && parsed.data.label === "open" && parsed.data.chatPaint !== undefined) {
    startupTiming.paint({ firstResponse: parsed.data.nav?.responseStart, chatPaint: parsed.data.chatPaint });
  }
  const path = join(dataDir, COLD_OPEN_FILE);
  mkdirSync(join(dataDir, "diag"), { recursive: true });
  let lines: string[] = [];
  try {
    lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
  } catch {
    // First record.
  }
  const { openId: id, ...record } = parsed.data;
  const joined = id ? opens.get(id) : undefined;
  if (id) opens.delete(id);
  // The page sends its record after its last mark, so the open reaches back that far from its arrival.
  const span = Math.max(0, ...[record.mount, record.sseOpen, record.hello, record.chatPaint, record.bots?.end, record.ping?.end, record.sse?.open, record.sse?.lastError].filter((mark) => mark !== undefined));
  const stalls = loopStallsDuring(now - span, now).map((stall) => ({ at: new Date(stall.start).toISOString(), ms: stall.ms, ...(stall.cause && { cause: stall.cause }) }));
  const timings = { ...joined, uptimeS: Math.round(process.uptime()), ...(stalls.length ? { stalls } : {}) };
  lines.push(JSON.stringify({ receivedAt: new Date(now).toISOString(), via, ...record, server: timings, serverStart: SERVER_START }));
  writeFileAtomic(path, `${lines.slice(-COLD_OPEN_KEEP).join("\n")}\n`);
  return { status: 200 };
}
