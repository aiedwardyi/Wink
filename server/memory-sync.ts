import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { createHash, randomBytes } from "node:crypto";
import { homedir, hostname, userInfo } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { z } from "zod";

import { writeFileAtomic } from "./atomic.ts";
import { checkFolder } from "./folder-check.ts";
import { DREAMED_FILE, shareUndone } from "./dream-archive.ts";
import { goneNotes, isRestingFile, mergeResting, RESTING_FILE, restLost, restNoteKey, retireCorrected, salvageResting, standing, standingOf } from "./note-rest.ts";
import { mergeTimelines, PICKS_FILE } from "./picks.ts";
import { syncRoots, syncWriteRoot } from "./sync-roots.ts";
import { isNotedFile, parkWiped, settleNoted } from "./memory-noted.ts";
import { isMemoryTopicName, memoryPathSafe, memoryTopicNames } from "./memory-topics.ts";
import { clearSwaps, DELETED_COPY, DONE_LOG, MEMORY_SEED, OVERFLOW_FILE, REPLACED_FILE } from "./workspace.ts";

// each PC writes only its own snapshot here; builds before it share one copy per file under "memory" and never read this folder
const MEMORY_SYNC_DIR = "memory-v2";
const FORMAT = "orbit.memory-sync";
const LEDGER_FILE = "memory-sync-v2.json";
const LEGACY_LEDGER_FILE = "memory-sync.json";
const LEGACY_SYNC_DIR = "memory";
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;
const DEVICE = /^[0-9a-f]{12}$/;
const SNAPSHOT_FILE = /^([0-9a-f]{12})\.json$/;
const PARKED_FILE = /^memory\/([\s\S]*)\.conflict-[0-9a-f]{8}\.md$/;
const PARKED_NOTE = "<!-- memory sync:";
const MEMORY_FILE = "MEMORY.md";

/** MEMORY.md, or a side file under memory/ that sync carries. */
export const isSyncedFile = (file: string) => file === MEMORY_FILE || (file.startsWith("memory/") && isMemoryTopicName(file.slice("memory/".length)));

// Snapshot routing only. Older readers reject the entire snapshot if files contains a wider name.
const isOlderBuildFile = (file: string) => file === MEMORY_FILE || /^memory\/[\w][\w .-]{0,199}\.md$/.test(file);

// 1.0.344 validates both files and wide. Route names it cannot read through an optional field it skips.
function snapshotList(file: string): "files" | "wide" | "extra" | "rest" | "replaced" {
  // 1.0.352 would offer the list to the bot as a forgotten note, so it travels in a field that build does not read
  if (isRestingFile(file.slice("memory/".length))) return "rest";
  // 1.0.372 neither joins replaced-notes-history.md nor skips it in memoryHealthOf
  if (file === `memory/${REPLACED_FILE}`) return "replaced";
  if (isOlderBuildFile(file)) return "files";
  const parts = file.split("/").slice(1);
  const leaf = parts.pop()!;
  return parts.length <= 3 && /^[\p{L}\p{N}_][\p{L}\p{N}\p{M}_ .-]{0,199}\.md$/u.test(leaf)
    && parts.every((part) => /^[\p{L}\p{N}_][\p{L}\p{N}\p{M}_ .-]{0,99}(?<![ .])$/u.test(part)) ? "wide" : "extra";
}

/** Device id -> the newest edit from that PC a copy includes. */
const versionsSchema = z.record(z.string().regex(DEVICE), z.number().int().positive().max(Number.MAX_SAFE_INTEGER));
type Versions = z.infer<typeof versionsSchema>;
// epoch ms a Date can hold
const time = z.number().int().nonnegative().max(8.64e15);
// the PC a copy came from and when the user last messaged the bot there, so every PC ranks a relayed copy the same
const rankSchema = z.object({ device: z.string().regex(DEVICE), talkedAt: time });
type Rank = z.infer<typeof rankSchema>;

// a copy's lineage: joined, the texts (short hashes) a join built it from; edits, each local edit since, as the text it started from and the lines it cut; twice: the copies it wrote of a line that then stood there more than once; wrote: the lines it wrote (short hashes, "" for forgotten ones), at: this PC's version then; tie: cuts taken over from the copy that lost, or from one a join took in, then with its versions; hand: the cuts no night made, true for all of them
const lineage = { joined: z.array(z.string()).optional(), edits: z.array(z.object({ from: z.string(), cut: z.array(z.string()), twice: z.array(z.string()).optional(), wrote: z.array(z.string()).optional(), at: versionsSchema.optional(), tie: z.boolean().optional(), vv: versionsSchema.optional(), hand: z.union([z.boolean(), z.array(z.string())]).optional() })).optional() };
type Edit = { from: string; cut: string[]; twice?: string[]; wrote?: string[]; at?: Versions; tie?: boolean; vv?: Versions; hand?: boolean | string[] };
type Lineage = { joined?: string[]; edits?: Edit[] };

// an older PC may publish a name this build cannot hold (aux.md on a Mac); only that entry is skipped, not the whole snapshot
const filesSchema = z.record(
  z.string(),
  // tidied: the versions a night, a return or an Undo changed, when that is all that changed since them; grew, taken: the texts and cuts from before a join, apart from joined and edits because an older build would take the join for one somebody edited
  z.object({ vv: versionsSchema, at: time, text: z.string().nullable(), by: rankSchema.optional(), tidied: versionsSchema.optional(), ...lineage, grew: lineage.joined, taken: lineage.edits })
    .transform(({ grew, taken, ...entry }) => (grew && taken ? { ...entry, joined: [...grew, ...(entry.joined ?? [])], edits: [...taken, ...(entry.edits ?? [])] } : entry.joined?.[2] ? { ...entry, joined: ["", ...entry.joined] } : entry)),
).transform((files) => Object.fromEntries(Object.entries(files).filter(([file]) => isSyncedFile(file))));

const snapshotSchema = z.object({
  format: z.literal(FORMAT),
  version: z.literal(1),
  device: z.string().regex(DEVICE),
  // when the user last messaged this bot on that PC
  talkedAt: time,
  files: filesSchema,
  wide: filesSchema.optional(),
  extra: filesSchema.optional(),
  rest: filesSchema.optional(),
  replaced: filesSchema.optional(),
  // this build joins copies by line, so a set-aside copy in its snapshot is one it meant to keep apart
  joins: z.literal(1).optional(),
}).transform(({ wide, extra, rest, replaced, ...snapshot }) => ({ ...snapshot, files: { ...snapshot.files, ...wide, ...extra, ...rest, ...replaced } }));
type Snapshot = z.infer<typeof snapshotSchema>;

const ledgerSchema = z.object({
  device: z.string().regex(DEVICE).optional(),
  jobDevice: z.string().regex(DEVICE).optional(),
  jobOwners: z.record(z.string().regex(ID), z.string().regex(ID)).optional(),
  // owners from a log whose base never arrived; a pinned owner replaces them
  jobFallbacks: z.record(z.string().regex(ID), z.string().regex(ID)).optional(),
  host: z.string().optional(),
  clock: z.number().int().nonnegative().optional(),
  talked: z.record(z.string(), time).optional(),
  bots: z.record(
    z.string(),
    z.object({
      // per file: the versions this PC holds, the hash of the text they describe, when that text was edited, and the PC it came from
      files: z.record(z.string(), z.object({ vv: versionsSchema, hash: z.string().nullable(), at: time, by: rankSchema.optional(), tidied: versionsSchema.optional(), ...lineage })),
      // what the last pass read, so a bot nothing touched since skips reading every PC's copy
      seen: z.string().optional(),
      // the idle tidy's last change to MEMORY.md, as text hashes, and the lines it brought back, until a pass takes it in
      tidy: z.object({ from: z.string(), to: z.string(), returned: z.array(z.string()).optional() }).optional(),
    }),
  ),
});
export type MemorySyncLedger = z.infer<typeof ledgerSchema>;
type FileState = MemorySyncLedger["bots"][string]["files"][string];

/** The older build's ledger: `<botSyncId>/<file>` -> the hash it last agreed on; `~<botSyncId>/<file>` -> the other PC's hash its copy builds on. */
export type LegacyMemoryLedger = Record<string, string>;

export type MemorySyncResult = "pushed" | "pulled" | "conflict" | "current" | "skipped";

export function loadMemorySyncLedger(dataDir: string): MemorySyncLedger {
  try {
    return ledgerSchema.parse(JSON.parse(readFileSync(join(dataDir, LEDGER_FILE), "utf8")));
  } catch {
    return { bots: {} };
  }
}

export function saveMemorySyncLedger(dataDir: string, ledger: MemorySyncLedger): void {
  mkdirSync(dataDir, { recursive: true });
  writeFileAtomic(join(dataDir, LEDGER_FILE), `${JSON.stringify(ledger, null, 2)}\n`, { mode: 0o600 });
}

/** Saves the ledger unless it equals `saved`, the text last written; returns what is now on disk. A failed save throws, so the caller still holds the old text and the next call retries. */
export function saveMemorySyncLedgerIfChanged(dataDir: string, ledger: MemorySyncLedger, saved: string): string {
  const text = JSON.stringify(ledger);
  if (text === saved) return saved;
  saveMemorySyncLedger(dataDir, ledger);
  return text;
}

export function loadLegacyMemoryLedger(dataDir: string): LegacyMemoryLedger {
  try {
    return z.record(z.string(), z.string()).parse(JSON.parse(readFileSync(join(dataDir, LEGACY_LEDGER_FILE), "utf8")));
  } catch {
    return {};
  }
}

export function memorySyncDir(folder: string, botSyncId: string): string {
  if (!ID.test(botSyncId)) throw new Error("Invalid bot sync id");
  return join(folder, MEMORY_SYNC_DIR, botSyncId);
}

/** The user messaged this bot on this PC, so this PC's copy wins a tie. */
export function markTalked(ledger: MemorySyncLedger, botSyncId: string, now = Date.now()): void {
  (ledger.talked ??= {})[botSyncId] = now;
}

/** A peer's snapshot landed: idle bots take it now; a bot mid-turn is skipped, so its turn's settle must sync it. */
export function peerMemoryLanded(botSyncId: string, botMap: Record<string, string>, busy: (botId: string) => boolean, sync: (botId: string) => void): void {
  for (const [botId, syncId] of Object.entries(botMap)) if (syncId === botSyncId && !busy(botId)) sync(botId);
}

const hash = (text: string | null) => (text === null ? null : createHash("sha256").update(text).digest("hex"));

// null = absent; undefined = unreadable (a Drive placeholder), left alone until a later pass
function readText(path: string, file: string): string | null | undefined {
  try {
    const text = readFileSync(path, "utf8");
    return file === MEMORY_FILE && (!text.trim() || text === MEMORY_SEED) ? null : text;
  } catch (error) {
    if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR")) return null;
    return undefined;
  }
}

function writeText(path: string, text: string | null): void {
  // the two files Auto Notes writes: MEMORY.md, and the overflow file one folder down
  const file = basename(path) === MEMORY_FILE ? MEMORY_FILE : `memory/${basename(path)}`;
  const root = file === MEMORY_FILE ? dirname(path) : dirname(dirname(path));
  const notes = isNotedFile(file) ? file : undefined;
  if (notes) parkWiped(root);
  if (text === null) rmSync(path, { force: true });
  else {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileAtomic(path, text, { mode: 0o600 });
  }
  if (notes) settleNoted(root, notes);
}

// Windows maps overlong paths and NTFS components (> 255 UTF-16 units) to ENOENT.
function isPathTooLong(error: unknown, fallbackPath: string): boolean {
  if (!(error instanceof Error && "code" in error)) return false;
  if (error.code === "ENAMETOOLONG") return true;
  if (process.platform !== "win32" || error.code !== "ENOENT") return false;
  const seen = [fallbackPath];
  if ("path" in error && typeof error.path === "string") seen.push(error.path);
  if ("dest" in error && typeof error.dest === "string") seen.push(error.dest);
  return seen.some((candidate) => candidate.length >= 248 || candidate.split(/[\\/]/).some((part) => part.length > 255));
}

// MEMORY.md plus every synced file under memory/; undefined when a topic folder exists but cannot be listed
function memoryFiles(root: string): string[] | undefined {
  const names = memoryTopicNames(root);
  return names && [MEMORY_FILE, ...names.map((name) => `memory/${name}`)];
}

function readRaw(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

// partial: a snapshot file could not be read or parsed (a Drive placeholder), so a pass over it must not be taken as seen
type Snapshots = Snapshot[] & { partial?: true };

const partialOf = (snapshots: Snapshot[], partial: boolean): Snapshots => (partial ? Object.assign(snapshots, { partial: true as const }) : snapshots);

// undefined when the folder cannot be listed; a snapshot Drive has not finished delivering is skipped until it parses
function readSnapshots(dir: string): Snapshots | undefined {
  if (!existsSync(dir)) return [];
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return undefined;
  }
  let partial = false;
  const read = names.sort().flatMap((name) => {
    const device = SNAPSHOT_FILE.exec(name)?.[1];
    try {
      const parsed = device ? snapshotSchema.safeParse(JSON.parse(readFileSync(join(dir, name), "utf8"))) : undefined;
      return parsed?.success && parsed.data.device === device ? [parsed.data] : [];
    } catch {
      partial ||= Boolean(device);
      return [];
    }
  });
  return partialOf(read, partial);
}

// a file written within this of the pass may change again under the same time and size, so it is never taken as seen
const RACY_MS = 2_000;

// sizes and times of every file a pass reads, plus the state it compares them to; undefined when a folder cannot be listed or a file is too new to trust
function passInputs(dirs: string[], workspace: string, local: string[], bot: MemorySyncLedger["bots"][string], talkedAt: number, me: string, now: number) {
  const paths = local.map((file) => join(workspace, file));
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    try {
      paths.push(...readdirSync(dir).sort().map((name) => join(dir, name)));
    } catch {
      return undefined;
    }
  }
  const stats: string[] = [String(existsSync(workspace))];
  for (const path of paths) {
    try {
      const stat = statSync(path);
      if (Math.max(stat.mtimeMs, stat.ctimeMs) > now - RACY_MS) return undefined;
      stats.push(`${path}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`);
    } catch {
      stats.push(`${path}:-`);
    }
  }
  return hash(JSON.stringify([stats, bot.files, talkedAt, me])) ?? undefined;
}

async function readSnapshotsAsync(dir: string): Promise<Snapshots | undefined> {
  if (!existsSync(dir)) return [];
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return undefined;
  }
  let partial = false;
  const read = await Promise.all(names.sort().map(async (name) => {
    const device = SNAPSHOT_FILE.exec(name)?.[1];
    try {
      const parsed = device ? snapshotSchema.safeParse(JSON.parse(await readFile(join(dir, name), "utf8"))) : undefined;
      return parsed?.success && parsed.data.device === device ? [parsed.data] : [];
    } catch {
      partial ||= Boolean(device);
      return [];
    }
  }));
  return partialOf(read.flat(), partial);
}

type SnapshotsRead = Array<Snapshots | undefined> & { at?: number };

/** One bot's snapshots per sync root, read off the event loop; pass them to syncBotMemory as `snapshots`. */
export async function readMemorySnapshots(folder: string, botSyncId: string): Promise<SnapshotsRead> {
  const at = Date.now();
  try {
    return Object.assign(await Promise.all(syncRoots(folder, MEMORY_SYNC_DIR).map((root) => readSnapshotsAsync(join(root, botSyncId)))), { at });
  } catch {
    return Object.assign([undefined], { at });
  }
}

/** Background jobs belong to the bot's original profile publisher, even during delayed sync. */
export function tidiesHere(ledger: MemorySyncLedger, botSyncId: string, device: string, jobMachine?: string): boolean {
  return Boolean(ledger.device && ledger.jobDevice === (jobMachine ?? ledger.device) && (ledger.jobOwners?.[botSyncId] ?? ledger.jobFallbacks?.[botSyncId]) === device);
}

/** Kept across a hostname change, different for a copied ~/.orbit; undefined when the OS has no machine id. */
export function memoryJobMachine(dataDir: string, id: string | undefined): string | undefined {
  return id && createHash("sha256").update(`wink-memory-jobs\0${id}\0${resolve(dataDir)}`).digest("hex").slice(0, 12);
}

/** Pins the bot's publisher for good; a fallback holds only until a publisher is known. True when the owner here changed. */
export function pinMemoryJobOwner(ledger: MemorySyncLedger, botSyncId: string, owner: string | undefined, fallback?: string): boolean {
  const owners = ledger.jobOwners ??= {};
  if (Object.hasOwn(owners, botSyncId)) return false;
  const fallbacks = ledger.jobFallbacks;
  const held = fallbacks && Object.hasOwn(fallbacks, botSyncId) ? fallbacks[botSyncId] : undefined;
  if (owner) {
    owners[botSyncId] = owner;
    if (held) delete fallbacks![botSyncId];
    return true;
  }
  if (held === fallback) return false;
  if (fallback) (ledger.jobFallbacks ??= {})[botSyncId] = fallback;
  else delete fallbacks![botSyncId];
  return true;
}

/** The idle tidy changed MEMORY.md from `before` to `after`: if the next pass finds only that change, a copy that holds what the tidy started from wins over it with nothing set aside. Save the ledger after it. */
export function markTidied(ledger: MemorySyncLedger, botSyncId: string, before: string, after: string): void {
  const bot = ledger.bots[botSyncId];
  if (!bot) return;
  const cut = new Set(cutLines(before, after));
  const returned = [...new Set([...(bot.tidy?.returned ?? []).filter((line) => !cut.has(line)), ...cutLines(after, before)])];
  bot.tidy = { from: bot.tidy?.to === hash(before) ? bot.tidy.from : hash(before)!, to: hash(after)!, ...(returned.length ? { returned } : {}) };
}

let machineId: string | undefined;

function machine(): string {
  if (machineId) return machineId;
  let user = "";
  try {
    user = userInfo().username;
  } catch {
    user = "";
  }
  machineId = createHash("sha256").update([hostname(), user, homedir()].join("\0")).digest("hex");
  return machineId;
}

// a ledger copied or restored onto another PC must not keep writing as the PC it came from
function deviceId(ledger: MemorySyncLedger, host: string, jobMachine?: string): string {
  const moved = Boolean(ledger.device && ledger.host !== host);
  // A copied ledger gets a new sync device, but keeps its original job binding; one bound to this unmoved device moves to the machine key.
  if (moved) ledger.jobDevice ??= ledger.device;
  else if (jobMachine && ledger.jobDevice === ledger.device) ledger.jobDevice = jobMachine;
  if (!ledger.device || moved) {
    ledger.device = randomBytes(6).toString("hex");
    ledger.host = host;
  }
  ledger.jobDevice ??= jobMachine ?? ledger.device;
  return ledger.device;
}

/** Mints this PC's memory device before the first sync, as the first sync would. */
export function ensureMemorySyncDevice(ledger: MemorySyncLedger, jobMachine?: string): string {
  return deviceId(ledger, machine(), jobMachine);
}

function tick(ledger: MemorySyncLedger): number {
  ledger.clock = (ledger.clock ?? 0) + 1;
  return ledger.clock;
}

// a includes every edit b does
const covers = (a: Versions, b: Versions) => Object.entries(b).every(([device, count]) => (a[device] ?? 0) >= count);

function joined(a: Versions, b: Versions): Versions {
  const out = { ...a };
  for (const [device, count] of Object.entries(b)) out[device] = Math.max(out[device] ?? 0, count);
  return out;
}

type Side = Rank & { at: number; vv: Versions; hash: string | null };

// a tie goes to the PC where the user last messaged the bot, then to the later edit; device order makes every PC pick the same one, and of two copies one PC made in one moment its own count tells the later
function wins(a: Side, b: Side): boolean {
  if (a.talkedAt !== b.talkedAt) return a.talkedAt > b.talkedAt;
  if (a.at !== b.at) return a.at > b.at;
  if (a.device !== b.device) return a.device > b.device;
  const [one, two] = [a.vv[a.device] ?? 0, b.vv[b.device] ?? 0];
  return one !== two ? one > two : (a.hash ?? "") > (b.hash ?? "");
}

// the older build agreed on this copy by pulling it from another PC, so it holds nothing that PC lacks
function settled(legacy: LegacyMemoryLedger | undefined, botSyncId: string, file: string, localHash: string | null): boolean {
  const base = legacy?.[`${botSyncId}/${file}`];
  return localHash !== null && base === localHash && legacy?.[`~${botSyncId}/${file}`] === base;
}

function editedAt(path: string, now: number): number {
  try {
    return Math.round(statSync(path).mtimeMs);
  } catch {
    return now;
  }
}

// files the older build deleted, and when: it kept no ledger entry for them, only a sidecar in its shared copy saying so
function olderBuildDeletes(folder: string, botSyncId: string, now: number): Map<string, number> {
  const root = join(folder, LEGACY_SYNC_DIR, botSyncId, ".ancestry");
  let topics: string[];
  try {
    topics = readdirSync(join(root, "memory")).filter((name) => name.endsWith(".md.json"));
  } catch {
    topics = [];
  }
  const deletes = new Map<string, number>();
  for (const file of [MEMORY_FILE, ...topics.map((name) => `memory/${name.slice(0, -".json".length)}`)]) {
    if (!isSyncedFile(file)) continue;
    const path = join(root, `${file}.json`);
    let sidecar: unknown;
    try {
      sidecar = JSON.parse(readFileSync(path, "utf8"));
    } catch {
      continue;
    }
    if (z.object({ hash: z.null() }).safeParse(sidecar).success) deletes.set(file, editedAt(path, now));
  }
  return deletes;
}

// Keep the folder intact even when its path is longer than the set-aside label.
function copyStem(file: string): string {
  if (file === MEMORY_FILE) return "MEMORY";
  const start = file.lastIndexOf("/") + 1;
  const folder = file.slice("memory/".length, start);
  const leaf = file.slice(start, file.lastIndexOf("."));
  const label = Array.from(leaf).slice(0, 170).join("");
  return folder + (Buffer.byteLength(label + ".deleted.conflict-00000000.md") > 255 ? "copy" : label);
}

// named by its contents, so two PCs setting aside the same copy write the same file
function park(workspace: string, file: string, text: string, at: number, deleted = false) {
  const stem = copyStem(file);
  const when = at ? `, last edited ${new Date(at).toISOString().slice(0, 16).replace("T", " ")} UTC` : "";
  const body = `${deleted ? DELETED_COPY + "," : PARKED_NOTE} a copy of ${file} set aside when two PCs changed it at once${when} -->\n${text}`;
  const name = `memory/${stem}${deleted ? ".deleted" : ""}.conflict-${hash(body)!.slice(0, 8)}.md`;
  if (!memoryPathSafe(workspace, name)) throw new Error("Cannot set aside a memory copy through a link");
  if (!existsSync(join(workspace, name))) writeText(join(workspace, name), body);
  return { name, body };
}

const MAX_EDITS = 32;
const MAX_CUT_LINES = 400;
const short = (text: string) => hash(text)!.slice(0, 16);
// CRLF and LF copies hold the same lines
const linesOf = (text: string) => text.split("\n").map((line) => line.replace(/\r$/, ""));
const nonblank = (text: string) => linesOf(text).filter((line) => line.trim());
const HEADING = /^#{1,6}\s/;

function counts(lines: string[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const line of lines) if (line.trim()) out.set(line, (out.get(line) ?? 0) + 1);
  return out;
}

// the lines of a that b holds in the same order, each with its line there: once the later of two that fit alike, once the earlier
function aligned(a: string[], b: string[]): Map<number, number>[] {
  const width = b.length + 1;
  const best = new Uint32Array((a.length + 1) * width);
  for (let i = 1; i <= a.length; i++) for (let j = 1; j < width; j++) {
    best[i * width + j] = a[i - 1] === b[j - 1] ? best[(i - 1) * width + j - 1]! + 1 : Math.max(best[(i - 1) * width + j]!, best[i * width + j - 1]!);
  }
  return [true, false].map((later) => {
    const held = new Map<number, number>();
    for (let i = a.length, j = b.length; i && j;) {
      const [up, back] = [best[(i - 1) * width + j]!, best[i * width + j - 1]!];
      if (a[i - 1] === b[j - 1] && (later || Math.max(up, back) < best[i * width + j]!)) held.set(--i, --j);
      else if (later ? back >= up : back > up) j--;
      else i--;
    }
    return held;
  });
}

// the headings above each line, and which section it stands in
function placesIn(lines: string[]) {
  const above: string[] = [];
  const headings: string[] = [];
  const section: number[] = [];
  for (const [at, line] of lines.entries()) {
    const level = HEADING.test(line) ? line.search(/\s/) : 0;
    if (level) above.length = level - 1;
    headings.push(above.join("\n"));
    section.push((section[at - 1] ?? 0) + Number(level > 0));
    if (level) above[level - 1] = line;
  }
  return { headings, section };
}

// how surely the other copy still holds each of these lines, 0 when it does not: the same lines right beside it, the same lines in its section, the same heading, and where both texts run alike.
// Infinity for every copy of a line when one of these signs speaks for a copy that would go, or when a join took the old name of one out of the other copy: the wrong one gone is never noticed.
function heldBy(lines: string[], other: string[], among: [string, number][], joined: boolean): number[] {
  const sure = lines.map(() => 0);
  const [later, earlier] = aligned(lines, other);
  const [ours, theirs] = [placesIn(lines), placesIn(other)];
  const [here, there] = [counts(lines), counts(other)];
  // a line that stands more than once, or whose name moves on, tells no place
  const telling = new Set(lines.filter((line) => here.get(line) === 1 && there.get(line) === 1 && !HEADING.test(line)));
  const pair = (at: number, to: number) => ours.section[at]! * other.length + theirs.section[to]!;
  const alike = new Map<number, number>();
  const told = new Set<number>();
  for (const [to, line] of other.entries()) {
    if (!telling.has(line)) continue;
    const at = lines.indexOf(line);
    told.add(ours.section[at]!);
    alike.set(pair(at, to), (alike.get(pair(at, to)) ?? 0) + 1);
  }
  // the nearest telling line above each line in its section: the task or the office it belongs to
  const [names, theirNames] = [[lines, ours.section] as const, [other, theirs.section] as const].map(([text, section]) => {
    let name = "";
    return text.map((line, at) => {
      if (section[at] !== section[at - 1]) name = "";
      const above = name;
      if (telling.has(line)) name = line;
      return above;
    });
  });
  // a line new to the other copy stands above it, before any that tells: it may have a new name
  const renamed = (at: number): boolean => {
    const line = lines[at - 1];
    return line !== undefined && (!there.has(line) || (!telling.has(line) && !HEADING.test(line) && renamed(at - 1)));
  };
  const stands = new Set(theirs.headings);
  for (const [line, n] of among) {
    const [copies, twins] = [lines, other].map((text) => [...text.keys()].filter((at) => text[at] === line)) as [number[], number[]];
    const pairs = copies.flatMap((at) => {
      // its heading still stands there, and no line tells the two sections apart
      const left = stands.has(ours.headings[at]!) && !told.has(ours.section[at]!) ? -1 : 0;
      return twins.map((to) => {
        const signs = [
          [-1, 1].filter((step) => lines[at + step] === other[to + step] && telling.has(lines[at + step]!)).length,
          alike.get(pair(at, to)) ?? 0,
          ours.headings[at] === theirs.headings[to] ? 1 : left,
          Number(later!.get(at) === to || earlier!.get(at) === to),
        ];
        const rank = signs.reduce((sum, sign) => sum + sign, later!.get(at) === to ? 0.5 : 0);
        // the same name chooses no copy, it only speaks against the wrong one
        return { at, to, signs: [...signs, Number(Boolean(names![at]) && names![at] === theirNames![to])], rank };
      });
    }).sort((a, b) => b.rank - a.rank || b.at - a.at || b.to - a.to);
    const holds = new Map<number, number[]>();
    for (const [k, { at, to, signs }] of pairs.entries()) {
      if (sure[at] || holds.has(to)) continue;
      holds.set(to, signs);
      sure[at] = pairs.length - k;
    }
    const going = new Set(copies.toSorted((a, b) => sure[a]! - sure[b]! || a - b).slice(0, n));
    if ((joined && copies.some(renamed)) || pairs.some(({ at, to, signs }) => going.has(at) && signs.some((sign, k) => sign > (holds.get(to)?.[k] ?? sign)))) for (const at of copies) sure[at] = Infinity;
  }
  return sure;
}

// what the other copy's own edits cut stays cut; of equal lines the one it no longer holds goes, and none when that is not sure
function without(text: string, cut: string[], other: string, joined = false): string {
  const raw = text.split("\n");
  const lines = linesOf(text);
  const full = [...lines.keys()].filter((at) => lines[at]!.trim());
  const have = counts(lines);
  const left = counts(cut);
  const some = [...left].filter(([line, n]) => n < (have.get(line) ?? 0));
  const sure = some.length ? heldBy(full.map((at) => lines[at]!), nonblank(other), some, joined) : [];
  const gone = new Set<number>();
  for (const k of [...full.keys()].sort((a, b) => (sure[a] ?? 0) - (sure[b] ?? 0) || a - b)) {
    const line = lines[full[k]!]!;
    const n = left.get(line) ?? 0;
    if (!n || sure[k] === Infinity) continue;
    left.set(line, n - 1);
    gone.add(full[k]!);
  }
  return raw.filter((_, at) => !gone.has(at)).join("\n");
}

// the most copies of a line that stood there at once: one edit cut them, or the first edits since the shared text did, one after the other
const mostAtOnce = (edits: Edit[], line: string) => {
  const times = edits.map(({ cut }) => cut.filter((each) => each === line).length);
  const end = times.indexOf(0);
  return Math.max(times.slice(0, end < 0 ? undefined : end).reduce((sum, n) => sum + n, 0), ...times);
};

// stays: a note a night cut there and that loads again by now. Only remove lines cut since the last shared text. A line both sides cut
// and the winner wrote again belongs to the new edit; one that stood in more sections than the winner cut goes there too.
function applyTieCuts(text: string, kept: Copy, other: string, lost: Copy, stays: (line: string) => boolean): [text: string, open: boolean, blind?: boolean] {
  const theirs = lost.edits ?? [];
  const ours = kept.edits ?? [];
  // last, when no edit of both starts from the same text: what was cut since the newest one that a join of the winner took in
  for (let i = ours.length - 1; i >= -1; i--) {
    // Returning to an earlier text after a rewrite is not another shared edit.
    if (i >= 0 && ours.findIndex((edit) => edit.from === ours[i]!.from) !== i) continue;
    const j = i < 0 ? theirs.findLastIndex((edit) => kept.joined?.includes(edit.from)) : theirs.findIndex((edit) => !edit.vv && edit.from === ours[i]!.from);
    if (j < 0) continue;
    const removed = counts(theirs.slice(j).flatMap((edit) => edit.cut));
    const twice = counts(theirs.slice(j).flatMap((edit) => edit.twice ?? []));
    const here = counts(ours.slice(Math.max(i, 0)).flatMap((edit) => edit.cut));
    const remaining = counts(linesOf(other));
    const cut: string[] = [];
    for (const [line, n] of counts(linesOf(text))) {
      if (stays(line)) continue;
      const missing = n - (remaining.get(line) ?? 0);
      const own = here.get(line) ?? 0;
      const shared = (removed.get(line) ?? 0) - (twice.get(line) ?? 0);
      const extra = own ? Math.min(mostAtOnce(theirs.slice(j), line), shared) - own : shared;
      for (let k = 0; k < Math.min(missing, extra); k++) cut.push(line);
    }
    // that PC's own join took lines out since the person's cut
    const joined = theirs.slice(j).some((edit) => edit.tie && edit.cut.length > 0);
    const left = without(text, cut, other, joined);
    return [left, cut.length > 0 && left === text, left !== text && ((i < 0 && unsure(kept)) || news(kept, lost).some((line) => !line || cut.map(short).includes(line)))];
  }
  return [text, false];
}

// a copy only its own PC ever edited, and not one the older build handed over
const firstCopy = (vv: Versions, by: Rank | undefined) => Object.keys(vv).length === 1 && !by;

// a join an older build made or passed on lost the cuts from before it, so nobody knows whether a line was written again since; "" goes first in the lineage of all that comes from one
const unsure = ({ joined }: Lineage) => joined?.length === 2 || joined?.[0] === "";

// a written line a join handed on (`at` and `vv`) is no edit, and an older build drops it: counted, this copy would seem to know the other's text
const ancestors = (copy: Lineage) => [...(copy.joined ?? []).filter(Boolean), ...(copy.edits ?? []).filter((edit) => !(edit.at && edit.vv)).map((edit) => edit.from)];

const left = (copy: Lineage, text: string) => ancestors(copy).filter((from) => from === text).length;

// An Undo gives an old text again, which every copy made since the night has left before: only one that left it once more grew from it.
const knows = (copy: Lineage, own: Lineage, text: string) => left(copy, text) > left(own, text);

// the newest text of its own that the copy has left as often as it did
const sharedText = (own: Lineage, copy: Lineage) =>
  ancestors(own).findLast((from, at, all) => left(copy, from) >= all.slice(0, at + 1).filter((each) => each === from).length);

// a copy's own edits since it last held `base`; undefined when it never did, or that part of its lineage was dropped
function editsSince(copy: Lineage, base: string): NonNullable<Lineage["edits"]> | undefined {
  const at = (copy.edits ?? []).findLastIndex((edit) => edit.from === base);
  return at >= 0 ? copy.edits!.slice(at) : copy.joined?.includes(base) ? (copy.edits ?? []) : undefined;
}

const cutSince = (copy: Lineage, base: string) => editsSince(copy, base)?.flatMap((edit) => edit.cut);

// the ones among them a person made; a line written down again goes by its last cut
function cutByHand(copy: Lineage, base: string | undefined): string[] {
  const byHand = new Set<string>();
  for (const { cut, hand } of base === undefined ? [] : editsSince(copy, base) ?? []) {
    for (const line of cut) byHand.delete(line);
    for (const line of Array.isArray(hand) ? hand : hand ? cut : []) byHand.add(line);
  }
  return [...byHand];
}

function markHand(cut: string[], byHand: (line: string) => boolean): Pick<Edit, "hand"> {
  const lines = cut.filter(byHand);
  return lines.length ? { hand: lines.length === cut.length || lines } : {};
}

// what a person took out of either copy since their shared text while a night put it to rest in the other
function handCuts(a: Lineage, b: Lineage, textA: string, textB: string): string[] {
  const base = sharedText(a, b);
  const one = (copy: Lineage, text: string, twin: Lineage) => {
    const [held, gone] = [new Set(linesOf(text)), new Set(base === undefined ? [] : cutSince(twin, base))];
    return cutByHand(copy, base).filter((line) => !held.has(line) && gone.has(line));
  };
  return [...one(a, textA, b), ...one(b, textB, a)];
}

// what a person took out on a PC whose older build has no list; a line this copy cut as well can be the night's own cut, taken over in a tie
function takenOut(copy: Lineage, own: Lineage, text: string): string[] {
  if (knows(copy, own, text)) return cutSince(copy, text)!;
  const base = sharedText(own, copy);
  if (base === undefined) return [];
  const mine = new Set(cutSince(own, base));
  return cutSince(copy, base)!.filter((line) => !mine.has(line));
}

type Dated = Lineage & { vv: Versions; tidied?: Versions };

// b holds no version of what the tidy made of a, not even through a third PC
const unmet = (a: Dated, b: Dated) => a.tidied !== undefined && Object.entries(a.vv).every(([device, count]) => count <= (a.tidied![device] ?? 0) || (b.vv[device] ?? 0) <= (a.tidied![device] ?? 0));

// A line both copies took out of their shared one, each by itself, is no longer the user's note, unless a person wrote it down again. A later cut may be the other's own, taken over in a tie.
function correctedNotes(a: Dated, b: Dated, textA: string, textB: string, again: (held: [boolean, boolean], line: string) => boolean): string[] {
  const base = sharedText(a, b);
  if (base === undefined) return [];
  const apart = unmet(a, b) || unmet(b, a);
  const [hereA, hereB] = [new Set(linesOf(textA)), new Set(linesOf(textB))];
  // an older build drops the marks, so a later cut of a line the other copy holds again may be the night's
  const cuts = (copy: Dated, held: Set<string>) => editsSince(copy, base)!.flatMap((edit, at) => (edit.tie || (at && !apart) ? [] : at ? edit.cut.filter((line) => !held.has(line)) : edit.cut));
  const other = new Set(cuts(b, hereA));
  // one cut known to be a person's is enough
  return [...cuts(a, hereB).filter((line) => other.has(line) && !again([hereA.has(line), hereB.has(line)], line)), ...handCuts(a, b, textA, textB)];
}

type Listed = ReturnType<typeof standing>;
const nightsIn = (...lists: Array<string | null | undefined>) => salvageResting(lists.reduce<string>((all, list) => mergeResting(all, list ?? ""), "")).nights;
const listed = (...lists: Array<string | null | undefined>): Listed => standing(nightsIn(...lists));
const noteOn = (list: Listed, line: string) => standingOf(list, { kind: "note", id: hash(line)!.slice(0, 8) });

// The list travels on its own, so a note it has as loading again must be in the copy that stays, unless that copy's own edits cut it.
function keepReturned(text: string, kept: Lineage, lost: string, other: Lineage, moves: (line: string) => boolean, tookBack: (line: string) => boolean): string {
  const base = sharedText(other, kept);
  if (base === undefined) return text;
  const cut = new Set(cutSince(kept, base)!.filter((line) => !tookBack(line)));
  const here = new Set(linesOf(text).map(restNoteKey));
  const back = new Set(linesOf(lost).filter((line) => line.trim() && moves(line) && !cut.has(line) && !here.has(restNoteKey(line))));
  return back.size ? joinCopies(text, linesOf(lost).filter((line) => back.has(line) || (HEADING.test(line) && here.has(restNoteKey(line)))).join("\n")) : text;
}

// legacy: the older build handed this copy over, so its history with every PC is unknown
type Copy = Lineage & { vv: Versions; by?: Rank; legacy?: boolean; text: string | null };

// holds the notes of a PC the other copy never met
const metMore = (copy: Copy, other: Copy) => !copy.legacy && !other.legacy && Object.keys(copy.vv).some((device) => !Object.hasOwn(other.vv, device));

// each holds first notes the other never saw, so neither may replace the other; edits of one text on three PCs still tie
const strangers = (a: Copy, b: Copy) => metMore(a, b) && metMore(b, a) && (Boolean(a.joined || b.joined) || !ancestors(a).some((from) => ancestors(b).includes(from)));

// what `copy` cut since it last held a text the other held too; nothing when they share no PC, unknown when that text or an edit since is forgotten; a join's lineage ends with its own text
const cutApart = (copy: Copy, other: Copy) => {
  const base = ancestors(copy).findLast((from) => ancestors(other).includes(from));
  const whole = !copy.edits?.length || copy.edits.some((edit) => edit.from === base) || copy.edits[0]!.from === copy.joined?.at(-1);
  if (base !== undefined) return whole ? cutFor(copy, base, other) : undefined;
  return Object.keys(copy.vv).some((device) => Object.hasOwn(other.vv, device)) ? undefined : [];
};

// a join nobody has edited since, built from `base`
const freshJoinOf = (copy: Copy, base: string) => Boolean(copy.joined?.includes(base) && !copy.edits?.some((edit) => !edit.tie));

// the lines `copy` holds that it wrote itself, unseen by `other`; "" when it forgot which
const news = (copy: Copy, other: Copy) => ["", ...linesOf(copy.text ?? "").map(short)].filter((line) => copy.edits?.some((edit) => edit.at && !covers(other.vv, edit.at) && edit.wrote!.includes(line)));

// what `copy` cut since `base`, but no line the other wrote unseen by it; of a cut its join took over, a line the other cut as well or saw cut, and still holds, was written again
const cutFor = (copy: Copy, base: string, other: Copy) => {
  const known = (other.edits ?? []).flatMap((edit) => edit.cut);
  const wrote = news(other, copy);
  return editsSince(copy, base)?.flatMap((edit) => (edit.vv && covers(other.vv, edit.vv) ? [] : edit.cut.filter((line) => !wrote.includes(short(line)) && !(edit.vv && known.includes(line)))));
};

// a join goes on from every text either copy grew from and ends with its own, with every line cut on the way and each one written that a cut may still meet
function joinLineage(a: Copy, b: Copy, inputs: string[], merged: string): Lineage {
  const from = short(merged);
  const taken = (copy: Copy) => {
    const cut = (copy.edits ?? []).flatMap((edit) => (edit.vv ? [] : edit.cut));
    const held = new Set(["", ...linesOf(copy.text ?? "").map(short)]);
    // `at` first sorts these before the cuts, so a full list drops them and not a cut
    const wrote = (copy.edits ?? []).map((edit) => ({ from, at: edit.at, cut: [], wrote: (edit.wrote ?? []).filter((line) => held.has(line)), tie: true, vv: edit.at })).filter((edit) => edit.wrote.length);
    return [...wrote, ...(copy.edits ?? []).filter((edit) => edit.vv && !edit.at).map((edit) => ({ ...edit, from })), ...(cut.length ? [{ from, cut, tie: true, vv: copy.vv }] : [])];
  };
  const edits = [...new Set([...taken(a), ...taken(b)].map((edit) => JSON.stringify(edit)))].sort().map((edit): Edit => JSON.parse(edit));
  const texts = [...new Set([...ancestors(a), ...ancestors(b)])].sort().filter((text) => !inputs.includes(text));
  return { joined: [...(unsure(a) || unsure(b) ? [""] : []), ...[...texts, ...inputs, from].slice(-MAX_EDITS)], ...(edits.length ? { edits: recent(edits) } : {}) };
}

// `copy` never saw the other's notes, so clearing its own is no word on them, also when the other joined its first notes and it went on without having seen that
const unseen = (copy: Copy, other: Copy) =>
  strangers(copy, other) || (firstCopy(copy.vv, copy.by) && !other.legacy && Boolean(copy.edits?.some((edit) => other.joined?.includes(edit.from))));

// two copies changed at once are joined line by line when nothing either removed would come back: one never saw the other's first notes, or one is an unedited join of a text the other grew from, with the cuts of both since then known
function joinCuts(a: Copy, b: Copy): [string[], string[]] | undefined {
  if (unseen(a, b) || unseen(b, a)) {
    const [cutA, cutB] = [cutApart(a, b), cutApart(b, a)];
    if (cutA && cutB) return [cutA, cutB];
  }
  for (const base of ancestors(a).reverse()) {
    if (!freshJoinOf(a, base) && !freshJoinOf(b, base)) continue;
    const [cutA, cutB] = [cutFor(a, base, b), cutFor(b, base, a)];
    if (cutA && cutB) return [cutA, cutB];
  }
  return undefined;
}

// every line of both copies, as many times as either holds it, minus what the other side cut; the longer copy is the frame and the other's lines land under their own heading
function joinCopies(a: string, b: string, cutA: string[] = [], cutB: string[] = []): string {
  const longer = nonblank(a).length - nonblank(b).length;
  const [plainA, plainB] = [short(linesOf(a).join("\n")), short(linesOf(b).join("\n"))];
  const order = longer || (plainA !== plainB ? (plainA > plainB ? 1 : -1) : short(a) > short(b) ? 1 : -1);
  const [base, other, baseCutByOther, otherCutByBase] = order > 0 ? [a, b, cutB, cutA] : [b, a, cutA, cutB];
  const eol = base.includes("\r\n") ? "\r" : "";
  const inBase = counts(linesOf(base));
  const inOther = counts(linesOf(other));
  const cutOfBase = counts(baseCutByOther);
  const cutOfOther = counts(otherCutByBase);
  const want = new Map<string, number>();
  for (const line of new Set([...inBase.keys(), ...inOther.keys()])) {
    want.set(line, Math.max(0, (inBase.get(line) ?? 0) - (cutOfBase.get(line) ?? 0), (inOther.get(line) ?? 0) - (cutOfOther.get(line) ?? 0)));
  }
  const frame = without(base, [...inBase].flatMap(([line, n]) => Array<string>(Math.max(0, n - want.get(line)!)).fill(line)), other);
  const out = frame.split("\n");
  const have = counts(linesOf(frame));
  const key = (at: number) => out[at]!.replace(/\r$/, "");
  // before the blank lines that close the section starting at `from` (the whole file when -1)
  const sectionEnd = (from: number) => {
    let end = from + 1;
    while (end < out.length && !(from >= 0 && HEADING.test(key(end)))) end++;
    while (end > from + 1 && !key(end - 1).trim()) end--;
    return end;
  };
  let heading = -1;
  for (const line of linesOf(other)) {
    if (!line.trim() || (have.get(line) ?? 0) >= want.get(line)!) {
      if (HEADING.test(line)) heading = out.findIndex((_, at) => key(at) === line);
      continue;
    }
    have.set(line, (have.get(line) ?? 0) + 1);
    const at = sectionEnd(HEADING.test(line) ? -1 : heading);
    const lead = HEADING.test(line) && at > 0 && key(at - 1).trim() ? [eol] : [];
    out.splice(at, 0, ...lead, line + eol);
    if (HEADING.test(line)) heading = at + lead.length;
  }
  return out.join("\n");
}

// every nonblank line of a set-aside copy is in its file, in the same order
function covered(main: string, copy: string): boolean {
  const lines = linesOf(main);
  let at = 0;
  for (const line of linesOf(copy)) {
    if (!line.trim()) continue;
    while (at < lines.length && lines[at] !== line) at++;
    if (at === lines.length) return false;
    at++;
  }
  return true;
}

// the lines a local edit removed from the text it started from
function cutLines(before: string, after: string): string[] {
  const left = counts(linesOf(after));
  return linesOf(before).filter((line) => {
    if (!line.trim()) return false;
    const n = left.get(line) ?? 0;
    if (n) left.set(line, n - 1);
    return !n;
  });
}

// a title as Markdown reads it: up to three spaces before the marks, or a row of = or - right under the words. HEADING is where joins put lines, so an edit is asked with both: a title moved with its lines keeps its name
const titled = (line: string, under = "") => /^ {0,3}#{1,6}(\s|$)/.test(line) || (/^ {0,3}(=+|-+)\s*$/.test(under) && !/^\s*($|>|([-*+]|\d+[.)])\s|[=-]+\s*$)/.test(line));

// the lines an edit wrote (short hashes): new ones, each one under another heading than before, and each one that kept neither the line above nor the line below it. A heading is its words and which of how many it is; one that is gone and left the very same lines under a new one only got a new name. "" when others changed their order, as nobody can say which was moved
function written(before: string, after: string, opens: typeof titled): string[] {
  const lists = (text: string) => linesOf(text).reduce<string[][]>((all, line, at, lines) => (opens(line, lines[at + 1]) ? all.push([line]) : line.trim() && all.at(-1)!.push(line), all), [[""]]);
  const title = ([heading]: string[]) => heading!.replace(/^ *#+/, "");
  const [old, fresh] = [lists(before), lists(after)];
  const [had, has, stood] = [counts(old.map(title)), counts(fresh.map(title)), new Set(old.flat())];
  const named = (all: string[][], many: Map<string, number>) => {
    const left = new Map(many);
    return new Map(all.map((list) => {
      const n = left.get(title(list))!;
      left.set(title(list), n - 1);
      return [list, `${n}/${many.get(title(list))}${title(list)}`];
    }));
  };
  const names = new Map([...named(old, had), ...named(fresh, has)]);
  const renamed = (list: string[]) => (has.has(title(list)) ? undefined : fresh.find((other) => !had.has(title(other)) && other.slice(1).filter((line) => stood.has(line)).join("\n") === list.slice(1).join("\n")));
  const places = (all: string[][]) => all.flatMap((list) => {
    const name = names.get((all === old && renamed(list)) || list);
    return [list[0]!, ...list.slice(1).map((line) => `${name}\0${line}`)];
  });
  const [was, is] = [places(old), places(fresh)];
  const [then, now] = [counts(was), counts(is)];
  const order = (lines: string[]) => lines.filter((line) => then.get(line) === now.get(line)).join("\n");
  const beside = (places: string[], lines: string[]) => places.map((place, at) => [`${lines[at - 1]}\n${place}`, `${place}\n${lines[at + 1]}`]);
  const near = new Set(beside(was, old.flat()).flat());
  const alone = beside(is, fresh.flat()).map((pairs) => !pairs.some((pair) => near.has(pair)));
  return [...(order(was) === order(is) ? [] : [""]), ...new Set([...cutLines(is.join("\n"), was.join("\n")), ...is.filter((_, at) => alone[at])].map((line) => short(line.slice(line.indexOf("\0") + 1))))];
}

// the newest edits, the last one whatever its size, so a long-lived copy's lineage stays small; what the others wrote stays as "", with its versions
function recent(edits: Edit[]): Edit[] {
  let at = edits.length - 1;
  let lines = edits[at]!.cut.length;
  while (at > 0 && edits.length - at < MAX_EDITS && lines + edits[at - 1]!.cut.length <= MAX_CUT_LINES) lines += edits[--at]!.cut.length;
  const [first, ...rest] = edits.slice(at) as [Edit, ...Edit[]];
  const gone = edits.slice(0, at).reduce<Versions>((vv, edit) => joined(vv, edit.at ?? {}), {});
  if (!Object.keys(gone).length) return [first, ...rest];
  return first.vv ? [{ from: first.from, at: gone, cut: [], wrote: [""], tie: true, vv: gone }, first, ...rest] : [{ ...first, wrote: ["", ...(first.wrote ?? [])], at: joined(gone, first.at ?? {}) }, ...rest];
}

// an older build that lost a tie to this PC's first copy, or won it, set the other copy aside under the same versions
function setAsideTwin(snapshot: Snapshot, file: string, vv: Versions): string | null {
  const stem = copyStem(file);
  const same = (other: Versions) => covers(other, vv) && covers(vv, other);
  for (const [name, entry] of Object.entries(snapshot.files)) {
    if (PARKED_FILE.exec(name)?.[1] === stem && entry.text?.startsWith(PARKED_NOTE) && same(entry.vv)) return entry.text.slice(entry.text.indexOf("\n") + 1);
  }
  return null;
}

// a set-aside copy its file already holds has nothing left to merge
function dropMergedCopies(workspace: string, texts: Map<string, string | null>, changed: Set<string>): string[] {
  const dropped: string[] = [];
  for (const [file, parked] of texts) {
    const stem = PARKED_FILE.exec(file)?.[1];
    if (stem === undefined || !parked || parked.startsWith(DELETED_COPY)) continue;
    const original = /^<!-- memory sync: a copy of (.+) set aside when two PCs changed it at once/.exec(parked)?.[1];
    const source = original ?? (stem === "MEMORY" ? MEMORY_FILE : `memory/${stem}.md`);
    if (!changed.has(source)) continue;
    const main = texts.get(source);
    if (!main) continue;
    const body = parked.startsWith(PARKED_NOTE) ? parked.slice(parked.indexOf("\n") + 1) : parked;
    if (!covered(main, body)) continue;
    // A writer may have changed either file during this pass.
    if (readText(join(workspace, source), source) !== main || readText(join(workspace, file), file) !== parked) continue;
    rmSync(join(workspace, file), { force: true });
    dropped.push(file);
  }
  return dropped;
}

/** True when nothing a pass reads has changed since the last one, so its snapshots need not be read at all. */
export async function memorySyncUnchanged(folder: string, bot: string, workspace: string, ledger: MemorySyncLedger, { now = Date.now(), host = machine() }: MemorySyncOptions = {}): Promise<boolean> {
  const known = ledger.bots[bot];
  if (!known?.seen) return false;
  const device = deviceId(ledger, host);
  const talked = ledger.talked?.[bot] ?? 0;
  const seen = known.seen;
  const same = await checkFolder({ folder, bot, workspace, now, host, ledger: { host, device, bots: { [bot]: known }, talked: { [bot]: talked } } });
  return same === true && seen === ledger.bots[bot]?.seen && (ledger.talked?.[bot] ?? 0) === talked && ledger.device === device;
}

export function unchangedMemoryFiles(folder: string, botSyncId: string, workspace: string, ledger: MemorySyncLedger, { now = Date.now(), host = machine() }: MemorySyncOptions = {}): boolean {
  const known = ledger.bots[botSyncId];
  if (!known?.seen) return false;
  try {
    const local = memoryFiles(workspace);
    const dirs = syncRoots(folder, MEMORY_SYNC_DIR).map((root) => join(root, botSyncId));
    return Boolean(local) && known.seen === passInputs(dirs, workspace, local ?? [], known, ledger.talked?.[botSyncId] ?? 0, deviceId(ledger, host), now);
  } catch {
    return false;
  }
}

export type MemorySyncOptions = { now?: number; legacy?: LegacyMemoryLedger; host?: string; snapshots?: SnapshotsRead };

/** Syncs one bot's memory through one snapshot per PC: a copy is replaced only by one that includes it, and a tie sets the losing copy aside. */
export function syncBotMemory(
  folder: string,
  botSyncId: string,
  workspace: string,
  ledger: MemorySyncLedger,
  { now = Date.now(), legacy, host = machine(), snapshots: read }: MemorySyncOptions = {},
): Record<string, MemorySyncResult> {
  memorySyncDir(folder, botSyncId);
  const me = deviceId(ledger, host);
  let dir: string;
  let dirs: string[];
  try {
    dir = join(syncWriteRoot(folder, MEMORY_SYNC_DIR, join(botSyncId, `${me}.json`)), botSyncId);
    dirs = syncRoots(folder, MEMORY_SYNC_DIR).map((root) => join(root, botSyncId));
  } catch {
    return {};
  }
  clearSwaps(workspace);
  const localFiles = memoryFiles(workspace);
  if (!localFiles) return {};
  const talkedAt = ledger.talked?.[botSyncId] ?? 0;
  const known = ledger.bots[botSyncId];
  if (!read && known?.seen && known.seen === passInputs(dirs, workspace, localFiles, known, talkedAt, me, now)) return {};
  const groups = read ?? dirs.map(readSnapshots);
  if (groups.some((group) => !group)) return {};
  const snapshots = groups.flatMap((group) => group ?? []);
  const firstSync = !ledger.bots[botSyncId];
  const bot = (ledger.bots[botSyncId] ??= { files: {} });
  // a wiped or never-created workspace has nothing to publish; forgetting it pulls instead of deleting everywhere, from this PC's own snapshot too
  const restore = !existsSync(workspace);
  if (restore) bot.files = {};
  // a restored ledger must not hand out counts this PC already published
  for (const entry of snapshots.flatMap((snapshot) => Object.values(snapshot.files))) {
    ledger.clock = Math.max(ledger.clock ?? 0, entry.vv[me] ?? 0);
  }
  const own = snapshots.find((snapshot) => snapshot.device === me);
  const remotes = snapshots.filter((snapshot) => restore || snapshot !== own);
  const mine: Rank = { talkedAt, device: me };
  // a copy keeps its first PC's rank as other PCs relay it; this PC's own copies rank by its current talkedAt
  const from = (snapshot: Snapshot, entry: Snapshot["files"][string]): Rank | undefined => {
    const by = entry.by ?? { talkedAt: snapshot.talkedAt, device: snapshot.device };
    return by.device === me ? undefined : by;
  };
  // a delete the older build finished must not come back from another PC's copy
  const migrating = firstSync && Object.keys(legacy ?? {}).some((key) => key.startsWith(`${botSyncId}/`));
  const deletes = migrating ? olderBuildDeletes(folder, botSyncId, now) : new Map<string, number>();
  const files = [
    ...new Set([...localFiles, ...Object.keys(bot.files), ...deletes.keys(), ...remotes.flatMap((snapshot) => Object.keys(snapshot.files))]),
  ].sort();
  const results: Record<string, MemorySyncResult> = {};
  const texts = new Map<string, string | null>();
  const changed = new Set<string>();
  let met = false;
  const list = `memory/${RESTING_FILE}`;
  const ownList = memoryPathSafe(workspace, list) ? readText(join(workspace, list), list) : null;
  const allNights = nightsIn(ownList, ...remotes.map((snapshot) => snapshot.files[list]?.text));
  const allLists = standing(allNights);
  const ownLists = listed(ownList);
  // whether a line taken out here was loading: this PC's own list says so, whatever another PC's night did meanwhile
  const loaded = (line: string) => (noteOn(ownLists, line) ?? noteOn(allLists, line))?.back === true;
  // the notes that rested already when this PC last published the line
  const restedThen = [...listed(own?.files[list]?.text).values()].filter(({ kind, back }) => kind === "note" && !back);
  const restedAs = (line: string) => restedThen.filter(({ text }) => restNoteKey(text) === restNoteKey(line)).map(({ text }) => text);
  const corrected = new Set(goneNotes(allNights).values());
  const spill = `memory/${OVERFLOW_FILE}`;
  const copies = [own, ...remotes].flatMap((snapshot) => (snapshot?.files[MEMORY_FILE]?.text ? [`${snapshot.files[MEMORY_FILE].text}\n${snapshot.files[spill]?.text ?? ""}`] : []));
  // the copy that stayed, with notes a night or an Undo brought back into the other: still a tidy to every edit made beside it
  const withReturned = (copy: Lineage & { at: number }, before: string, after: string, vv: Versions): FileState => ({
    vv: { ...vv, [me]: tick(ledger) }, hash: hash(after), at: copy.at, tidied: vv, joined: copy.joined, edits: recent([...(copy.edits ?? []), { from: short(before), cut: [] }]),
  });
  // a copy set aside again counts from the tie that did it now, so a deletion of the one before, under the same name, does not take it
  const setAside = (file: string, text: string, at: number, vv: Versions, deleted = false): string => {
    const { name, body } = park(workspace, file, text, at, deleted);
    const was = bot.files[name];
    const held = joined(was?.vv ?? {}, vv);
    bot.files[name] = was?.hash ? { ...was, vv: held } : { vv: held, hash: hash(body), at };
    if (!was?.hash) texts.set(name, body);
    return name;
  };
  // the list goes first: MEMORY.md without it after a stop would pass for the user's own cuts
  for (const file of files.includes(list) ? [list, ...files.filter((each) => each !== list)] : files) {
    const path = join(workspace, file);
    let text = isSyncedFile(file) && memoryPathSafe(workspace, file) ? readText(path, file) : undefined;
    if (text === undefined) {
      results[file] = "skipped";
      continue;
    }
    const saved = bot.files[file];
    // a join this PC took in on an older build came without its cuts, and only the copy it published then says so
    if (saved?.joined?.[0] && own?.files[file]?.joined?.[0] === "") bot.files[file] = { ...saved, joined: ["", ...saved.joined] };
    let state: FileState | undefined = bot.files[file];
    const previous = state?.hash;
    let result: MemorySyncResult = "current";
    const localHash = hash(text);
    const tidy = file === MEMORY_FILE ? bot.tidy : undefined;
    if (tidy) delete bot.tidy;
    // brought back and taken out again since the last pass: no published text held it, so the cuts below miss it
    if (tidy?.returned) for (const line of cutLines(tidy.returned.join("\n"), text ?? "")) if (loaded(line)) corrected.add(line);
    // a PC that lost its ledger holds a copy another PC already published: that copy, not a new edit, whichever snapshot it reads first
    const published = !state && localHash !== null && legacy?.[`${botSyncId}/${file}`] !== localHash ? remotes.flatMap((snapshot) => (snapshot.files[file] && hash(snapshot.files[file].text) === localHash ? [{ snapshot, entry: snapshot.files[file] }] : [])) : [];
    if (published.length) {
      const [{ snapshot, entry }] = published;
      state = bot.files[file] = { vv: published.reduce((vv, copy) => joined(vv, copy.entry.vv), {}), hash: localHash, at: entry.at, by: from(snapshot, entry), tidied: entry.tidied, joined: entry.joined, edits: entry.edits };
    }
    if (state ? state.hash !== localHash : localHash !== null) {
      // a copy unchanged since the older build agreed on it is no new edit: a pulled one gives way, and none wins a tie on talkedAt
      const legacyCopy = !state && firstSync && legacy?.[`${botSyncId}/${file}`] === localHash;
      // versions the tidy started from; none at all would be held by every copy
      const tidied = state && Object.keys(state.vv).length && tidy?.from === state.hash && tidy.to === localHash ? (state.tidied ?? state.vv) : undefined;
      const vv = legacyCopy && settled(legacy, botSyncId, file, localHash) ? {} : { ...state?.vv, [me]: tick(ledger) };
      // the text this edit started from is what this PC last published, for cleared notes an empty one; without it the lineage ends here
      const before = own?.files[file]?.text;
      const from = !state || before === undefined || hash(before) !== state.hash ? undefined : before ?? (file === MEMORY_FILE ? "" : undefined);
      const cut = from === undefined ? [] : cutLines(from, text ?? "");
      const held = counts(linesOf(text ?? ""));
      const added = from === undefined ? [] : cutLines(text ?? "", from);
      const twice = added.filter((line) => held.get(line)! > 1);
      const wrote = from === undefined || tidied ? [] : [...new Set([(line: string) => HEADING.test(line), titled].flatMap((opens) => written(from, text ?? "", opens)))];
      const hand = file === MEMORY_FILE && !tidied ? markHand(cut, (line) => noteOn(ownLists, line)?.back !== false) : {};
      const edits = from === undefined || (text === null && file !== MEMORY_FILE) ? undefined : recent([...(state?.edits ?? []), { from: short(from), cut, ...(twice.length ? { twice } : {}), ...(wrote.length ? { wrote, at: { [me]: vv[me]! } } : {}), ...hand }]);
      // only lines of an earlier text came back: an Undo a stop kept from saying so
      const undone = state?.tidied && text !== null && from !== undefined && ancestors(state).includes(short(text)) && !cutLines(from, text).length ? state.tidied : undefined;
      const next: FileState = { vv, hash: localHash, at: editedAt(path, now), by: legacyCopy ? { device: me, talkedAt: 0 } : undefined, tidied: tidied ?? undone };
      if (file === MEMORY_FILE && !next.tidied) for (const line of cut) {
        // a line the list has as loading was taken out by a person or a bot, and so was one written down again while it rested
        if (loaded(line)) corrected.add(line);
        else for (const note of restedAs(line)) corrected.add(note);
      }
      if (edits) {
        next.joined = state?.joined;
        next.edits = edits;
      }
      state = bot.files[file] = next;
      result = "pushed";
    } else if (!state && deletes.has(file)) {
      state = bot.files[file] = { vv: { [me]: tick(ledger) }, hash: null, at: deletes.get(file)!, by: { device: me, talkedAt: 0 } };
    }
    try {
      for (const snapshot of remotes) {
        const entry = snapshot.files[file];
        if (!entry) continue;
        const theirs = hash(entry.text);
        const by = from(snapshot, entry);
        const newer: boolean = state ? covers(entry.vv, state.vv) : true;
        const parted: boolean = file === MEMORY_FILE && state !== undefined && theirs !== state.hash && text !== null && entry.text !== null && !knows(entry, state, short(text)) && !knows(state, entry, short(entry.text));
        // two copies that ended alike, one cleared, or one that held the other's text by itself: no lines are compared below
        if (file === MEMORY_FILE && state && !parted && !newer && !covers(state.vv, entry.vv)) {
          for (const line of handCuts(state, entry, text ?? "", entry.text ?? "")) corrected.add(line);
        }
        // an older build broke a tie against this PC's untouched first copy and set the other copy aside: both copies' lines, as this build would have joined them
        const twin: string | null = state && text !== null && entry.text !== null && newer && !snapshot.joins && firstCopy(state.vv, state.by) && Object.keys(entry.vv).length > 1 ? setAsideTwin(snapshot, file, entry.vv) : null;
        if (state && twin !== null && entry.text !== null) {
          const both = joinCopies(entry.text, twin);
          if (!covered(both, entry.text)) setAside(file, entry.text, entry.at, entry.vv);
          writeText(path, both);
          text = both;
          state = bot.files[file] = { vv: { ...joined(state.vv, entry.vv), [me]: tick(ledger) }, hash: hash(both), at: Math.max(state.at, entry.at), joined: [short(entry.text), short(twin)].sort() };
          result = "pulled";
          continue;
        }
        if (!state || theirs === state.hash) {
          // nothing here yet, or the same text: take what it knows
          if (!state && theirs !== null) {
            writeText(path, entry.text);
            text = entry.text;
            result = "pulled";
          }
          state = bot.files[file] = state ? { ...state, vv: joined(state.vv, entry.vv) } : { vv: entry.vv, hash: theirs, at: entry.at, by, tidied: entry.tidied, joined: entry.joined, edits: entry.edits };
          continue;
        }
        const older = covers(state.vv, entry.vv);
        if (older && !newer) continue;
        // an older build may have joined the correction already, so its copy is newer rather than a tie; two PCs that both tidied corrected nothing
        if (parted) met = true;
        const [hereList, thereList]: [Listed, Listed] = parted ? [listed(ownList), listed(snapshot.files[list]?.text)] : [new Map(), new Map()];
        // a copy only tidied since gives way to one that holds every version it started from; true both ways, neither has an edit the other lacks
        const weYield: boolean = Boolean(state.tidied && covers(entry.vv, state.tidied));
        const theyYield: boolean = Boolean(entry.tidied && covers(state.vv, entry.tidied));
        if (parted && !(weYield && theyYield)) {
          // a note that side's own list does not know was written down again by a person
          const again = ([here, there]: [boolean, boolean], line: string) => (here && !noteOn(hereList, line)) || (there && !noteOn(thereList, line));
          // a cut the side's own list knows was a night's
          for (const line of correctedNotes(state, entry, text!, entry.text!, again)) if (!noteOn(hereList, line) || !noteOn(thereList, line)) corrected.add(line);
        }
        // a cut its own list explains was the night's, and an Undo took it back since
        const tookBack = (own: Listed) => (line: string) => noteOn(own, line)?.back === false && noteOn(allLists, line)?.back === true && !corrected.has(line);
        const returned = (line: string) => parted && noteOn(allLists, line)?.back === true && !corrected.has(line);
        // a copy built on this one's exact text holds every change of it, whatever the versions say
        const mineCopy: Copy = { ...state, text, legacy: state.by?.device === me };
        const theirCopy = { ...entry, legacy: entry.by?.device === snapshot.device };
        // lineage only settles copies a join made or would make; two edits of one shared copy still tie
        const related = Boolean(mineCopy.joined || theirCopy.joined) || strangers(mineCopy, theirCopy);
        const grewFromMine: boolean = related && text !== null && !news(mineCopy, theirCopy).length && knows(entry, state, short(text));
        if (grewFromMine || (newer && !older)) {
          // a newer build has said so on its own list
          if (file === MEMORY_FILE && text !== null && !snapshot.files[list]) for (const line of takenOut(entry, state!, short(text))) if (noteOn(allLists, line)?.back) corrected.add(line);
          const whole: string | null = parted ? keepReturned(entry.text!, entry, text!, state, returned, tookBack(thereList)) : entry.text;
          writeText(path, whole);
          text = whole;
          state = bot.files[file] = whole !== entry.text ? withReturned(entry, entry.text!, whole!, joined(state.vv, entry.vv)) : { vv: grewFromMine ? joined(state.vv, entry.vv) : entry.vv, hash: theirs, at: entry.at, by, tidied: entry.tidied, joined: entry.joined, edits: entry.edits };
          result = "pulled";
          continue;
        }
        if (related && entry.text !== null && !news(theirCopy, mineCopy).length && knows(state, entry, short(entry.text))) {
          state = bot.files[file] = { ...state, vv: joined(state.vv, entry.vv) };
          continue;
        }
        // changed on two PCs at once, or the same versions with different text from a copied ledger
        const timeline = file === `memory/${PICKS_FILE}`;
        // the archive only ever gains lines, so its two copies join even when no lineage settles them, and a deleted copy joins as an empty one
        const archive = file === DREAMED_FILE || file === `memory/${REPLACED_FILE}` || DONE_LOG.test(file.replace(/^memory\//, ""));
        const resting = file === `memory/${RESTING_FILE}`;
        const [here, there]: [string | null, string | null] = file === DREAMED_FILE ? shareUndone(text ?? "", entry.text ?? "") : [archive || resting || unseen(mineCopy, theirCopy) ? text ?? "" : text, archive || resting || unseen(theirCopy, mineCopy) ? entry.text ?? "" : entry.text];
        const cuts: [string[], string[]] | undefined = here === null || there === null || timeline || resting ? undefined : joinCuts(mineCopy, theirCopy) ?? (archive ? [[], []] : undefined);
        // a line both cut and one holds was written again
        if (cuts) [cuts[0], cuts[1]] = [cutLines(cuts[0].join("\n"), cuts[1].join("\n")), cutLines(cuts[1].join("\n"), cuts[0].join("\n"))];
        const merged: string | null = here === null || there === null
          ? null
          : timeline ? mergeTimelines(here, there) : resting ? mergeResting(here, there) : cuts ? joinCopies(here, there, cuts[0], cuts[1]) : null;
        if (merged !== null) {
          // a line the join dropped or moved, beyond what a side cut on purpose, keeps a set-aside copy
          if (cuts) {
            for (const [copy, at, cut, other, side, twin] of [[here!, state.at, cuts[1], there!, mineCopy, theirCopy], [there!, entry.at, cuts[0], here!, theirCopy, mineCopy]] as const) {
              if (!covered(merged, unsure(side) || news(side, twin).includes("") ? copy : without(copy, cut, other))) setAside(file, copy, at, joined(state.vv, entry.vv));
            }
          }
          writeText(path, merged);
          const inputs = [short(text ?? ""), short(entry.text ?? "")].sort();
          text = merged;
          const next: FileState = { vv: { ...joined(state.vv, entry.vv), [me]: tick(ledger) }, hash: hash(merged), at: Math.max(state.at, entry.at) };
          if (cuts) Object.assign(next, joinLineage(mineCopy, theirCopy, inputs, merged));
          state = bot.files[file] = next;
          result = "pulled";
          continue;
        }
        const vv = joined(state.vv, entry.vv);
        const ours: boolean = weYield;
        if (weYield !== theyYield) {
          const stays: string | null = ours ? entry.text : text;
          // nothing is set aside here, so every line the other never held moves over
          const moves = (line: string) => noteOn(allLists, line)?.back !== false && !corrected.has(line);
          const whole: string | null = parted ? keepReturned(stays!, ours ? entry : state, ours ? text! : entry.text!, ours ? state : entry, moves, tookBack(ours ? thereList : hereList)) : stays;
          if (whole !== text) {
            writeText(path, whole);
            text = whole;
            result = "pulled";
          }
          state = bot.files[file] = whole !== stays ? withReturned(ours ? entry : state, stays!, whole!, vv) : ours ? { vv, hash: theirs, at: entry.at, by, joined: entry.joined, edits: entry.edits } : { ...state, vv };
          continue;
        }
        // A side file edited while another PC deleted it needs review even
        // though the copy we set aside contains the same lines as the file.
        // An unedited set-aside copy stays itself instead of nesting another `.deleted.conflict-` wrapper.
        const sideDeleted: boolean = file !== MEMORY_FILE && !mineCopy.legacy && !theirCopy.legacy && (text === null || entry.text === null);
        const uneditedParked: boolean = sideDeleted && PARKED_FILE.test(file) && file.endsWith(`.conflict-${hash((text ?? entry.text)!)!.slice(0, 8)}.md`);
        const deleted: boolean = sideDeleted && !uneditedParked;
        const keep: boolean = sideDeleted ? text !== null : wins({ ...(state.by ?? mine), at: state.at, vv: state.vv, hash: state.hash }, { ...(by ?? mine), at: entry.at, vv: entry.vv, hash: theirs });
        const winner: string | null = keep ? text : entry.text;
        const lost: string | null = keep ? entry.text : text;
        const review = uneditedParked ? null : deleted ? winner : lost;
        const lostAt = (deleted ? keep : !keep) ? state.at : entry.at;
        // both PCs park the same copy under the same versions, so either bot deleting it deletes it everywhere
        const parked = review === null ? null : setAside(file, review, lostAt, vv, deleted);
        const [left, open, blind]: [string | null, boolean, boolean?] = winner !== null && lost !== null
          ? applyTieCuts(winner, keep ? mineCopy : theirCopy, lost, keep ? theirCopy : mineCopy, tookBack(keep ? thereList : hereList))
          : [winner, false];
        const resolved: string | null = left !== null && lost !== null
          ? keepReturned(left, keep ? mineCopy : theirCopy, lost, keep ? theirCopy : mineCopy, returned, tookBack(keep ? hereList : thereList))
          : winner;
        // a line cut from a copy whose first edits are forgotten may have been written again
        if (blind) setAside(file, winner!, keep ? state.at : entry.at, vv);
        if (resolved !== text) writeText(path, resolved);
        text = resolved;
        state = bot.files[file] = keep ? { ...state, vv } : { vv, hash: theirs, at: entry.at, by, tidied: entry.tidied, joined: entry.joined, edits: entry.edits };
        // an older build settles an edit against a delete by rank and time; a newer version here makes it take the edit too
        if (sideDeleted) state = bot.files[file] = { ...state, vv: { ...vv, [me]: tick(ledger) } };
        // a cut left standing is a version too, or a PC that saw this tie the other way overwrites this copy
        if (open && winner === resolved) state = bot.files[file] = { ...state, vv: { ...vv, [me]: tick(ledger) } };
        if (winner !== null && resolved !== null && winner !== resolved) {
          const other: Copy = keep ? theirCopy : mineCopy;
          const persons: Set<string> = new Set(cutByHand(other, sharedText(other, keep ? mineCopy : theirCopy)));
          const cut: string[] = cutLines(winner, resolved);
          // Omit `by` so this PC owns the merged copy without matching the legacy sentinel (`by.device === me`).
          state = bot.files[file] = {
            vv: { ...vv, [me]: tick(ledger) },
            hash: hash(resolved),
            at: now,
            ...(state.joined ? { joined: state.joined } : {}),
            edits: recent([...(state.edits ?? []), { from: short(winner), cut, tie: true, ...markHand(cut, (line) => persons.has(line)) }]),
          };
        }
        result = "conflict";
        console.warn(
          `memory sync: ${botSyncId}/${file} changed on two PCs; kept ${keep ? "this" : "the other"} PC's copy${parked ? `, set the other aside as ${parked}` : ""}`,
        );
      }
      if (file === `memory/${PICKS_FILE}` && typeof text === "string") {
        for (const copy of files.filter((name) => /^memory\/decisions\.conflict-[0-9a-f]{8}\.md$/.test(name))) {
          const body = texts.get(copy);
          const merged: string | null = body ? mergeTimelines(text, body.replace(/^<!-- memory sync:[^\n]*\n/, "")) : null;
          if (merged === null || merged === text) continue;
          writeText(path, merged);
          text = merged;
          state = bot.files[file] = { vv: { ...state?.vv, [me]: tick(ledger) }, hash: hash(merged), at: now };
          result = "pulled";
        }
      }
    } catch (error) {
      if (!isPathTooLong(error, path)) throw error;
      if (saved) bot.files[file] = saved;
      else delete bot.files[file];
      if (tidy) bot.tidy = tidy;
      results[file] = "skipped";
      console.warn(`memory sync: skipped ${botSyncId}/${file} because the path is too long for this PC`);
      continue;
    }
    results[file] = result;
    // Discovering files on the first pass is not a merge.
    if (result === "conflict" || result === "pulled" || (previous !== undefined && previous !== state?.hash)) changed.add(file);
    texts.set(file, text);
  }
  const [rested, restedState] = [texts.get(list), bot.files[list]];
  const memory = texts.get(MEMORY_FILE);
  // two PCs met: what stayed in MEMORY.md does not rest
  const stayed = new Set(met && memory ? linesOf(memory) : []);
  const retired = rested && memory !== undefined ? retireCorrected(rested, corrected, now, stayed) : rested;
  const revised = retired && memory ? restLost(retired, [memory, texts.get(spill) ?? ""], copies) : retired;
  if (revised && restedState && revised !== rested) {
    writeText(join(workspace, list), revised);
    texts.set(list, revised);
    bot.files[list] = { vv: { ...restedState.vv, [me]: tick(ledger) }, hash: hash(revised), at: now };
    results[list] = "pushed";
  }
  for (const file of dropMergedCopies(workspace, texts, changed)) {
    const state = bot.files[file];
    texts.set(file, null);
    if (state?.hash) bot.files[file] = { vv: { ...state.vv, [me]: tick(ledger) }, hash: null, at: now };
    results[file] = "pushed";
  }
  const published: z.input<typeof filesSchema> = {};
  const wide: z.input<typeof filesSchema> = {};
  const extra: z.input<typeof filesSchema> = {};
  const rest: z.input<typeof filesSchema> = {};
  const replaced: z.input<typeof filesSchema> = {};
  const lists = { files: published, wide, extra, rest, replaced };
  for (const [file, state] of Object.entries(bot.files)) {
    const text = texts.get(file);
    // unreadable this pass: keep what this PC last published rather than claim a delete
    const entry = text === undefined ? own?.files[file] : { vv: state.vv, at: state.at, text, by: state.by, tidied: state.tidied, joined: state.joined, edits: state.edits };
    const { joined = [], edits = [] } = entry ?? {};
    const older = joined.length > 2 || edits.some((edit) => edit.vv) ? { joined: joined.slice(-3), edits: edits.filter((edit) => !edit.vv), grew: joined.slice(0, -3), taken: edits.filter((edit) => edit.vv) } : {};
    if (entry && isSyncedFile(file)) lists[snapshotList(file)][file] = { ...entry, ...older };
  }
  const snapshot: z.input<typeof snapshotSchema> = { format: FORMAT, version: 1, device: me, talkedAt, files: published, joins: 1 };
  if (Object.keys(wide).length) snapshot.wide = wide;
  if (Object.keys(extra).length) snapshot.extra = extra;
  if (Object.keys(rest).length) snapshot.rest = rest;
  if (Object.keys(replaced).length) snapshot.replaced = replaced;
  const body = `${JSON.stringify(snapshot)}\n`;
  const path = join(dir, `${me}.json`);
  // a replayed, half-written or placeholder copy of this PC's snapshot is rewritten, not trusted
  if (readRaw(path) !== body) {
    mkdirSync(dir, { recursive: true });
    writeFileAtomic(path, body, { mode: 0o600 });
  }
  const after = memoryFiles(workspace);
  // a skipped file or snapshot is retried by the next poll, so the pass is not recorded as seen
  const complete = !groups.some((group) => group?.partial) && !Object.values(results).includes("skipped");
  // a file written after the snapshots were read may not be what was read, so the racy window starts at the read
  bot.seen = complete && after ? passInputs(dirs, workspace, after, { files: bot.files }, talkedAt, me, Math.min(now, read?.at ?? now)) : undefined;
  return results;
}
