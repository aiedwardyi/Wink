import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { IncomingHttpHeaders, IncomingMessage } from "node:http";
import { join } from "node:path";
import { z } from "zod";
import { BUILT_REMINDER, parsePaneNote } from "../shared/pane-note.ts";
import { terminalReadGrant } from "./terminal-grant.ts";
import type { TerminalBridgeAccess } from "./terminal-snapshot.ts";

const MAILBOX_GRANT_PREFIX = "orbit-mailbox-v1";
const PANE_WEB_GRANT_PREFIX = "orbit-web-v1";
export const MAILBOX_SECRET_FILE = "mailbox-secret";
export const MAILBOX_STALE_GRANT = "stale grant: Wink's mailbox key changed, restart this pane";
const MAILBOX_SECRET_RE = /^[a-f0-9]{64}$/;
export const MAILBOX_NOTE_MAX_CHARS = 8000;
const MAILBOX_BODY_MAX_BYTES = 16 * 1024;
const MAILBOX_BODY_TIMEOUT_MS = 10_000;

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);

const mailboxScopeSchema = z.object({ pane: id, bot: id, teacher: id });

/** `report` is orbit-msg --report; `auto` is an engine hook; `stall` is the watcher. Absent is a plain note. */
export const mailboxPostSchema = z.object({
  permission: z.enum(["open", "closed"]).optional(),
  turnEnded: z.literal(true).optional(),
  text: z.string(), kind: z.enum(["report", "auto", "stall"]).optional(),
  messageId: z.string().uuid().optional(), sentAt: z.number().int().min(0).max(8.64e15).optional(), queued: z.literal(true).optional(),
  sentUptime: z.number().int().nonnegative().optional(),
});

export type MailboxIdentity = Pick<z.infer<typeof mailboxPostSchema>, "messageId" | "sentAt" | "queued">;

/** Older panes omit the id. Their deferred note needs the same UUID when the watcher posts it. */
export function mailboxMessageId(input: z.infer<typeof mailboxPostSchema>, launchId?: string): string {
  if (input.messageId) return input.messageId;
  const hex = createHash("sha256").update(JSON.stringify([input.kind, input.text, input.sentAt, launchId])).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export async function deferMailboxAuto(access: TerminalBridgeAccess | null, scope: { bot: string; pane: string }, text: string, fetchImpl: typeof fetch = fetch, identity?: MailboxIdentity): Promise<boolean> {
  if (!access) return false;
  try {
    const response = await fetchImpl(`${access.url}/v1/bots/${encodeURIComponent(scope.bot)}/terminal/attention`, {
      method: "POST",
      headers: { authorization: `Bearer ${terminalReadGrant(access.token, scope.bot)}`, "content-type": "application/json" },
      body: JSON.stringify({ sessionId: scope.pane, kind: "auto", text, identity }),
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) return false;
    return z.object({ raised: z.boolean() }).parse(await response.json()).raised;
  } catch {
    return false;
  }
}

/** Per-install, not per-boot, so live panes keep posting across a server restart. */
export function loadMailboxSecret(dir: string): string {
  const file = join(dir, MAILBOX_SECRET_FILE);
  try {
    const existing = readFileSync(file, "utf8").trim();
    if (MAILBOX_SECRET_RE.test(existing)) return existing;
  } catch {}
  const secret = randomBytes(32).toString("hex");
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, secret, { mode: 0o600 });
  chmodSync(file, 0o600);
  return secret;
}

/** Never the comms token: a leaked pane grant key must not also be API auth. */
export function mailboxSecretFor(userData: string | undefined, warn: (line: string) => void = console.warn): string {
  if (!userData) return randomBytes(32).toString("hex");
  try {
    return loadMailboxSecret(userData);
  } catch (error) {
    warn(`mailbox: could not persist the pane key; grants reset on restart: ${error instanceof Error ? error.message : String(error)}`);
    return randomBytes(32).toString("hex");
  }
}

/** Leads the grant so a key change reads as "stale", not "forged". */
function mailboxKeyId(secret: string): string {
  return createHash("sha256").update(`${MAILBOX_GRANT_PREFIX}:key:${secret}`).digest("hex").slice(0, 8);
}

type PaneGrant = (token: string, pane: string, bot: string, teacher: string) => string;

const paneGrant = (prefix: string): PaneGrant => (token, pane, bot, teacher) =>
  `${mailboxKeyId(token)}.${createHmac("sha256", token).update(`${prefix}:${pane}:${bot}:${teacher}`).digest("base64url")}`;

export const mailboxGrant = paneGrant(MAILBOX_GRANT_PREFIX);
export const permissionGrant = (id: string, state: string, text: string) => paneGrant(`orbit-permission-v1:${id}:${state}:${text}`);
/** orbit-web's grant: same key and scope as the mailbox's, never valid there. */
export const paneWebGrant = paneGrant(PANE_WEB_GRANT_PREFIX);

function mailboxGrantMatches(header: string | string[] | undefined, token: string, pane: string, bot: string, teacher: string, grant: PaneGrant = mailboxGrant): boolean {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- HTTP authorization is untyped request input.
  if (typeof header !== "string" || !header.startsWith("Bearer ")) return false;
  const got = Buffer.from(header.slice(7));
  const expected = Buffer.from(grant(token, pane, bot, teacher));
  return got.length === expected.length && timingSafeEqual(got, expected);
}

/** Scope rides in headers so the grant is checked before any body byte is read. */
export function mailboxScope(headers: IncomingHttpHeaders, token: string, grant: PaneGrant = mailboxGrant) {
  const scope = mailboxScopeSchema.safeParse({ pane: headers["x-orbit-pane"], bot: headers["x-orbit-bot"], teacher: headers["x-orbit-teacher"] });
  if (!scope.success) return { ok: false, error: "unauthorized" } as const;
  const { pane, bot, teacher } = scope.data;
  if (mailboxGrantMatches(headers.authorization, token, pane, bot, teacher, grant)) return { ok: true, ...scope.data } as const;
  const keyId = /^Bearer ([a-f0-9]{8})\./.exec(String(headers.authorization))?.[1];
  return { ok: false, error: keyId && keyId !== mailboxKeyId(token) ? MAILBOX_STALE_GRANT : "unauthorized" } as const;
}

type MailboxBody = { ok: true; value: unknown } | { ok: false; status: number; error: string };

/** Oversized bodies drain without being kept; a stalled one is destroyed at the deadline. */
export function readMailboxBody(req: IncomingMessage, maxBytes = MAILBOX_BODY_MAX_BYTES, timeoutMs = MAILBOX_BODY_TIMEOUT_MS): Promise<MailboxBody> {
  return new Promise((resolve) => {
    const tooLarge = { ok: false, status: 413, error: "body too large" } as const;
    const chunks: Buffer[] = [];
    let bytes = 0;
    const timer = setTimeout(() => req.destroy(), timeoutMs);
    if (Number(req.headers["content-length"]) > maxBytes) resolve(tooLarge);
    req.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes <= maxBytes) chunks.push(chunk);
    });
    req.on("end", () => {
      clearTimeout(timer);
      if (bytes > maxBytes) return resolve(tooLarge);
      try {
        resolve({ ok: true, value: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
      } catch {
        resolve({ ok: false, status: 400, error: "invalid JSON body" });
      }
    });
    req.on("close", () => {
      clearTimeout(timer);
      resolve({ ok: false, status: 408, error: "body timeout" });
    });
  });
}

// oxlint-disable-next-line no-control-regex -- keeps tab and newline; the name folds them to spaces
const UNSAFE_CONTROLS = /[\x00-\x08\x0b-\x1f\x7f\u0080-\u009F\u200E-\u200F\u202A-\u202E\u2066-\u2069]/g;

function sanitizeMailboxName(from: string): string {
  const flat = from.replace(UNSAFE_CONTROLS, " ").replace(/\s+/g, " ").trim().slice(0, 80);
  return flat || "unknown";
}

/** A pane's notes go to the bot that launched it. Ignores `teacher`: older panes still name their section chief. */
export function mailboxRecipient<T extends { id: string }>(bots: readonly T[], scope: { bot: string }): T | undefined {
  return bots.find((bot) => bot.id === scope.bot);
}

export { BUILT_REMINDER };

export function splitReportPath(text: string): { text: string; path: string } {
  const match = /\n\[truncated\]\nFull report: ([A-Za-z]:[\\/][^\n]+)$/.exec(text);
  return match ? { text: text.slice(0, match.index), path: match[1]! } : { text, path: "" };
}

/** Pane text is untrusted: strip escapes and controls, cap it, tag it. Null when nothing is left. */
export function mailboxNoteText(pane: string, from: string, botId: string, text: string, label?: string | null): string | null {
  const clean = text
    .replace(/\r\n?/g, "\n")
    // oxlint-disable-next-line no-control-regex -- terminal output carries ANSI escapes
    .replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)?|[@-_])/g, "")
    .replace(UNSAFE_CONTROLS, "")
    .trim();
  if (!clean) return null;
  const linked = splitReportPath(clean);
  const cut = linked.text.length > MAILBOX_NOTE_MAX_CHARS;
  const done = parsePaneNote(clean).status === "done" ? `\n${BUILT_REMINDER}` : "";
  const capped = `${cut ? linked.text.slice(0, MAILBOX_NOTE_MAX_CHARS) : linked.text}${done}${cut || linked.path ? "\n[truncated]" : ""}${linked.path ? `\nFull report: ${linked.path}` : ""}`;
  const who = sanitizeMailboxName(from);
  const pane8 = `[pane ${pane.slice(0, 8)}]`;
  const tag = label ? `${pane8} [${sanitizeMailboxName(label).replace(/\]/g, ")")}]` : pane8;
  return `${tag} from ${who} (${botId}): ${capped}`;
}
