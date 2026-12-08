import { opendir, realpath, stat } from "node:fs/promises";
import { freemem } from "node:os";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { VERIFY_LIMITS } from "../shared/live-verify.ts";
import { DATA_DIR } from "./config.ts";
import type { RuntimeEvent } from "./contracts.ts";
import { appEntry, type AppOptions } from "./verify-app.ts";
import { DOC_EXTS } from "./verify-doc-text.ts";
import type { DocFixOrigin, DocStart } from "./verify-doc.ts";
import { resolveVerifySite, type AutoStart } from "./verify-site.ts";
import { WORKSPACES_DIR } from "./workspace.ts";

const WEB = new Set([".html", ".htm", ".css", ".js", ".mjs", ".jsx", ".ts", ".tsx", ".vue", ".svelte", ".astro", ".svg", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".avif", ".ico"]);
const SKIP = new Set(["node_modules", "coverage"]);
const OPT_OUT = /(?:^|[.!?,;:\n]|\b(?:but|and|then)\b)\s*(?:please\s+)?(?:(?:don['’]?t|do\s+not|never)\s+(?:(?:check|verify|test)(?:\s*[/,]\s*(?:check|verify|test))*|run\s+(?:checks?|verification|tests?))|(?:skip|no)\s+(?:checks?|verification|tests?|testing))\b|(?:확인|검사|검증|테스트)\s*(?:하지\s*마|하지\s*말|빼고|없이|안\s*해도\s*(?:돼|되))/i;
const READ_ONLY = /^(?:Read|Grep|Glob|LS|WebFetch|WebSearch|TodoWrite|verify_site)$|^mcp__/i;
const DOC_ASK = /\b(?:translat|proofread)\w*|번역|교정|맞춤법|\b(?:write|draft|rewrite|revise|edit|check|review)\b[^.!?\n]{0,40}?\b(?:docs?|documents?|essays?|reports?|letters?|articles?|resumes?|memos?|proposals?)\b|(?:문서|보고서|에세이|편지|대본|이력서|자기소개서)[^.!?\n]{0,20}?(?:써|작성|검토|확인|고쳐|다듬)/i;

export interface VerifyAutoTurn {
  botId: string;
  threadId: string;
  roomThreadId?: string;
  turnId?: string;
  startedAt: number;
  roots: string[];
  peerRoots?: string[];
  depth: number;
  docFix?: string;
  ok: boolean;
  routine?: boolean;
  interrupted?: boolean;
  superseded?: boolean;
  humanId: string;
  humanText: string;
  reply: string;
}

interface VerifyAutoDeps {
  enabled(): boolean;
  skip?(threadId: string): boolean;
  startAuto(input: AutoStart): Promise<boolean | void>;
  cancelQueued?(threadId: string): void;
  startDocs?(input: DocStart): void;
  docTurnEnded?(input: VerifyAutoTurn): DocFixOrigin | void;
  log(line: string): void;
  freeMemory?(): number;
  scan?: typeof scanVerifyWrites;
  app?: AppOptions;
}
interface ToolTurn { tools: number; opaque: boolean; writes: Set<string>; sequence: number; checked?: number; names: Map<string, { title: string; readOnly: boolean }> }

const slashed = (path: string) => `/${path.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "").toLowerCase()}`;
const REF = /`([^`\n]+)`|(?<!\w)(?:"([^"\n]+)"|'([^\n]+?)'|“([^”\n]+)”|‘([^\n]+?)’)(?!\w)|([^\s"'`“”‘’<>()[\]|*?]+)/g;
const unlinked = (ref: string) => {
  if (!/^file:\/\//i.test(ref)) return ref;
  try { return decodeURIComponent(ref.replace(/^file:\/\/\/?/i, "")); } catch { return ref; }
};
// A whole reference in the reply must fit this file and no other document; any document containing its text (Final report.docx) makes it ambiguous.
const named = (reply: string, path: string, docs: string[]) => {
  const keys = [...new Set(docs)].map(slashed);
  return [...reply.matchAll(REF)].some(([, ...refs]) => {
    const ref = slashed(unlinked(refs.find(ref => ref !== undefined)!.trim().replace(/[.,;:!?]+$/, "").replace(/(\.\w+)[^\x00-\x7f]+$/, "$1")));
    const hits = keys.filter(key => key.includes(ref.slice(1)));
    return hits.length === 1 && hits[0] === slashed(path) && hits[0].endsWith(ref);
  });
};
// Under the data folder only a bot's workspace holds documents for the person, and never its memory.
const internal = (path: string) => {
  const rel = relative(DATA_DIR, path);
  if (isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) return false;
  const [id, ...rest] = relative(WORKSPACES_DIR, path).toLowerCase().split(sep);
  return id === ".." || !rest.length || rest[0] === "memory" || rest.length === 1 && rest[0] === "memory.md";
};

export async function scanVerifyWrites(root: string, since: number): Promise<string[]> {
  const paths: string[] = [];
  const ends = performance.now() + VERIFY_LIMITS.scanMs;
  let entries = 0;
  let stopped = false;
  const walk = async (folder: string): Promise<void> => {
    if (stopped || performance.now() >= ends || entries >= VERIFY_LIMITS.scanEntries) return;
    try {
      for await (const entry of await opendir(folder)) {
        if (stopped || performance.now() >= ends || entries++ >= VERIFY_LIMITS.scanEntries) break;
        if (entry.name.startsWith(".") || SKIP.has(entry.name) || entry.isSymbolicLink()) continue;
        const path = join(folder, entry.name);
        if (entry.isDirectory()) await walk(path);
        else if (entry.isFile() && (WEB.has(extname(path).toLowerCase()) || DOC_EXTS.has(extname(path).toLowerCase())) && (await stat(path)).mtimeMs >= since - 2_000 && !stopped) paths.push(path);
      }
    } catch {}
  };
  let timer: ReturnType<typeof setTimeout>;
  try {
    await Promise.race([walk(root), new Promise<void>(done => { timer = setTimeout(() => { stopped = true; done(); }, VERIFY_LIMITS.scanMs); })]);
  } finally { stopped = true; clearTimeout(timer!); }
  return paths;
}

async function entryFor(paths: string[], turn: VerifyAutoTurn): Promise<string | undefined> {
  const roots = (await Promise.all(turn.roots.map(root => realpath(root).catch(() => null)))).filter(root => root !== null);
  const owned = (path: string) => roots.some(root => {
    const rel = relative(root, path);
    return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
  });
  const candidates = (await Promise.all(paths.filter(path => WEB.has(extname(path).toLowerCase())).map(async path => {
    const full = await realpath(resolve(turn.roots[0]!, path)).catch(() => null);
    if (!full || !owned(full)) return null;
    const info = await stat(full).catch(() => null);
    return info?.isFile() ? { path: full, mtime: info.mtimeMs } : null;
  }))).filter(row => row !== null).sort((a, b) => b.mtime - a.mtime);
  if (!candidates.length) return;
  const tried = new Set<string>();
  for (const candidate of candidates) {
    if (/\.html?$/i.test(candidate.path) && !/^index\.html?$/i.test(candidate.path.split(/[\\/]/).at(-1)!)) {
      if (typeof await resolveVerifySite(candidate.path, turn.roots) !== "string") return candidate.path;
    }
    for (let folder = dirname(candidate.path); owned(folder) && !tried.has(folder);) {
      tried.add(folder);
      if ((await stat(join(folder, "index.html")).catch(() => null))?.isFile() && typeof await resolveVerifySite(folder, turn.roots) !== "string") return join(folder, "index.html");
      const parent = dirname(folder);
      if (parent === folder) break;
      folder = parent;
    }
  }
}

export async function sharesScanRoot(root: string, peers: string[]): Promise<boolean> {
  if (!peers.length) return false;
  const canonical = (path: string) => realpath(path).catch(() => resolve(path));
  const [folder, others] = await Promise.all([canonical(root), Promise.all([...new Set(peers)].map(canonical))]);
  const contains = (from: string, to: string) => {
    const rel = relative(from, to);
    return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
  };
  return others.some(other => contains(folder, other) || contains(other, folder));
}

export function createVerifyAuto(deps: VerifyAutoDeps) {
  const turns = new Map<string, ToolTurn>();
  const latest = new Map<string, object>();
  const key = (threadId: string, turnId?: string) => JSON.stringify([threadId, turnId]);
  const event = (event: RuntimeEvent) => {
    if (event.type !== "item.started" && event.type !== "item.completed" || event.itemType !== "tool" || !deps.enabled() || deps.skip?.(event.threadId)) return;
    const id = key(event.threadId, event.turnId);
    let turn = turns.get(id);
    if (!turn) { turn = { tools: 0, opaque: false, writes: new Set(), sequence: 0, names: new Map() }; turns.set(id, turn); }
    if (event.type === "item.started") {
      turn.tools++;
      // Only MCP calls omit a verb in this driver.
      if (event.itemId) turn.names.set(event.itemId, { title: event.title ?? "", readOnly: READ_ONLY.test(event.verb ?? event.title ?? "") || event.provider === "codex" && !event.verb });
      return;
    }
    const name = event.itemId ? turn.names.get(event.itemId) : undefined;
    if (event.itemId) turn.names.delete(event.itemId);
    if (name === undefined) turn.tools++;
    if (!event.ok || name?.title.includes("verify_site")) return;
    if (!event.writes?.length && name?.readOnly) return;
    turn.sequence++;
    if (!event.writes?.length) turn.opaque = true;
    for (const path of event.writes?.slice(0, 32) ?? []) turn.writes.add(path);
  };
  const checkStarted = (threadId: string, turnId: string) => {
    const id = key(threadId, turnId), turn = turns.get(id), sequence = turn?.sequence;
    return () => { if (turn && turns.get(id) === turn) turn.checked = sequence; };
  };
  const settled = async (input: VerifyAutoTurn) => {
    const threadId = input.roomThreadId ?? input.threadId;
    if (deps.skip?.(threadId)) return;
    const id = key(input.threadId, input.turnId), turn = turns.get(id);
    turns.delete(id);
    const docFixOrigin = deps.docTurnEnded?.(input);
    if (!turn?.tools || !turn.writes.size && !turn.opaque) return;
    latest.delete(input.threadId);
    deps.cancelQueued?.(input.threadId);
    if (!deps.enabled() || !input.ok || input.depth !== 0 || input.routine || input.interrupted || input.superseded || !input.roots[0] || OPT_OUT.test(input.humanText) || turn.checked !== undefined && turn.checked >= turn.sequence) return;
    const free = (deps.freeMemory ?? freemem)();
    if (free < VERIFY_LIMITS.autoFreeBytes) { deps.log(`Live Verify: skipped, low memory ${Math.floor(free / 1024 ** 2)} MiB`); return; }
    const token = {};
    latest.set(input.threadId, token);
    try {
      // In a shared folder the mtime scan cannot tell which parallel writer made a change.
      const canScan = turn.opaque && !await sharesScanRoot(input.roots[0], input.peerRoots ?? []);
      const paths = [...turn.writes], scanned = canScan ? (await (deps.scan ?? scanVerifyWrites)(input.roots[0], input.startedAt)).filter(path => !turn.writes.has(path)) : [];
      paths.push(...scanned);
      const entry = await appEntry(`${input.reply}\n${input.humanText}`, deps.app) ?? await entryFor([...new Set(paths)], input);
      if (latest.get(input.threadId) !== token) return;
      const found = entry ? [] : [...new Set(paths)].filter(path => DOC_EXTS.has(extname(path).toLowerCase()) && !internal(resolve(input.roots[0]!, path)));
      const asked = DOC_ASK.test(input.humanText);
      const made = async (path: string) => asked || ((await stat(resolve(input.roots[0]!, path)).catch(() => null))?.birthtimeMs ?? 0) >= input.startedAt - 2_000;
      // A document the bot wrote is for the person only when their message names or asks for it, or the reply or scan finds one the bot made this turn; the rest are its own notes.
      const docs: string[] = [];
      for (const path of found) if (named(input.humanText, path, found) || (scanned.includes(path) || named(input.reply, path, found)) && await made(path)) docs.push(path);
      if (latest.get(input.threadId) !== token) return;
      // A file only the mtime scan found may be the user's own: checked, never fixed, unless the reply names it.
      const unnamed = docs.filter(path => scanned.includes(path) && !named(input.reply, path, found));
      const runThread = input.roomThreadId ? { runThreadId: input.threadId } : {};
      if (docs.length && deps.startDocs) {
        const docInput: DocStart = { botId: input.botId, threadId, ...runThread, roots: input.roots, paths: docs, humanId: input.humanId };
        if (docFixOrigin) Object.assign(docInput, docFixOrigin);
        if (unnamed.length) docInput.scanned = unnamed;
        deps.startDocs(docInput);
        return;
      }
      if (!entry) { deps.log(`Live Verify: no entry for ${input.threadId}`); return; }
      if (await deps.startAuto({ botId: input.botId, threadId, ...runThread, entry, episode: JSON.stringify([input.botId, threadId, input.humanId, entry]) }) === false) deps.log(`Live Verify: skipped ${input.threadId}`);
    } catch { deps.log(`Live Verify: skipped ${input.threadId}`); }
    finally { if (latest.get(input.threadId) === token) latest.delete(input.threadId); }
  };
  return { event, checkStarted, settled };
}
