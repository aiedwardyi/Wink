import { createHash } from "node:crypto";
import { lstat, open, readdir, realpath, stat } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { z } from "zod";
import type { MapDiff, MapDiffLine, MapFile } from "../shared/map-pane.ts";
import { mapEmptyTree } from "../shared/map-empty-tree.mjs";
import { gitRead } from "./map-git-queue.ts";

const LIMIT = 512 * 1024;
export const MAP_LINE_LIMIT = 500;
const WHOLE_LIMIT = 5_000;
const WALK_LIMIT = 5_000;
const RANGE_LIMIT = 64;
const LIST_LIMIT = 32 * 1024 * 1024;
const NEW_FILES = 200;
const NEW_BYTES = 64 * 1024;

// A cloned or unzipped repo's own config can name commands; Map only reads, so none may run.
const NO_COMMANDS = ["-c", "core.fsmonitor=false", "-c", `core.hooksPath=${process.platform === "win32" ? "NUL" : "/dev/null"}`];

export async function mapGit(cwd: string, args: string[], limit = LIMIT): Promise<string> {
  const filters = args.includes("diff") ? await noFilters(cwd) : [];
  return git(cwd, [...NO_COMMANDS, ...filters, ...args], limit);
}

async function noFilters(cwd: string): Promise<string[]> {
  const keys = await git(cwd, ["config", "-z", "--name-only", "--get-regexp", "^filter\\."], LIMIT).catch(() => "");
  const names = new Set(keys.split("\0").map((key) => /^filter\.(.+)\.[^.]+$/s.exec(key)?.[1]).filter((name) => name !== undefined));
  return [...names].flatMap((name) => ["clean=", "smudge=", "process=", "required=false"].flatMap((value) => ["-c", `filter.${name}.${value}`]));
}

function git(cwd: string, args: string[], limit: number): Promise<string> {
  return gitBytes(cwd, args, limit).then((stdout) => stdout.toString("utf8"));
}

function gitBytes(cwd: string, args: string[], limit: number): Promise<Buffer> {
  // Older Git for Windows knows a folder only with forward slashes.
  return gitRead(["--literal-pathspecs", "-C", cwd, "-c", `safe.directory=${resolve(cwd).replaceAll("\\", "/")}`, ...args], limit);
}

export async function mapHead(cwd: string): Promise<string | null> {
  try {
    const head = (await mapGit(cwd, ["rev-parse", "HEAD"])).trim();
    return /^[a-f0-9]{40,64}$/.test(head) ? head : null;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") throw error;
    return mapEmptyTree((await mapGit(cwd, ["rev-parse", "--show-object-format"]).catch(() => "")).trim());
  }
}

async function fileText(cwd: string, path: string): Promise<{ text: string; capped: boolean; binary: boolean }> {
  const root = await realpath(cwd);
  const file = await realpath(resolve(cwd, path));
  const inside = relative(root, file);
  if (inside.startsWith("..") || isAbsolute(inside)) throw new Error("File is outside the working folder");
  const handle = await open(file, "r");
  try {
    const buffer = Buffer.alloc(LIMIT);
    const { bytesRead } = await handle.read(buffer, 0, LIMIT, 0);
    const size = (await handle.stat()).size;
    return { text: buffer.subarray(0, bytesRead).toString("utf8"), capped: size > bytesRead, binary: buffer.subarray(0, bytesRead).includes(0) };
  } finally { await handle.close(); }
}

async function addedFile(cwd: string, path: string): Promise<MapFile> {
  const root = await realpath(cwd);
  const file = await realpath(resolve(cwd, path));
  const inside = relative(root, file);
  if (inside.startsWith("..") || isAbsolute(inside)) throw new Error("File is outside the working folder");
  let added = 0;
  let binary = false;
  let last = -1;
  for await (const buffer of createReadStream(file)) {
    if (buffer.includes(0)) { binary = true; break; }
    for (const byte of buffer) if (byte === 10) added++;
    if (buffer.length) last = buffer[buffer.length - 1];
  }
  if (last !== -1 && last !== 10) added++;
  const result: MapFile = { path, added: binary ? 0 : added, removed: 0 };
  if (binary) result.binary = true;
  return result;
}

// The launch commit, until the trunk is merged or rebased in: from then on the trunk's commits are not the worker's.
export async function mapFork(cwd: string, launch: string): Promise<string> {
  try {
    const own = (await mapGit(cwd, ["symbolic-ref", "-q", "HEAD"]).catch(() => "")).trim();
    const refs = await mapGit(cwd, ["for-each-ref", "--format=%(refname)%00%(symref)%00%(upstream)", "refs/heads/main", "refs/heads/master", "refs/remotes/*/HEAD", "refs/remotes/*/main", "refs/remotes/*/master", ...own ? [own] : []]);
    const branch = (ref: string) => ref.replace(/^refs\/(?:heads|remotes\/[^/]+)\//, "");
    const trunk = new Set<string>();
    for (const [name, symref, upstream] of refs.split("\n").filter(Boolean).map(line => line.split("\0"))) {
      const ref = name === own ? upstream : symref || name;
      // A worker on the trunk itself keeps its launch commit: pushing must not empty its list.
      if (ref && branch(ref) !== branch(own)) trunk.add(ref);
    }
    if (!trunk.size) return launch;
    const fork = (await mapGit(cwd, ["merge-base", "HEAD", ...trunk])).trim();
    if (!/^[a-f0-9]{40,64}$/.test(fork) || fork === launch) return launch;
    return await mapGit(cwd, ["merge-base", "--is-ancestor", fork, launch]).then(() => launch, () => fork);
  } catch { return launch; }
}

// The bot has no launch commit: its work is what the trunk lacks, so a push to the trunk or a merge empties its list.
export async function mapTrunkFork(cwd: string): Promise<string | null> {
  const [head, own, refs] = await Promise.all([
    mapGit(cwd, ["rev-parse", "--verify", "-q", "HEAD"]).then(text => text.trim(), () => ""),
    mapGit(cwd, ["symbolic-ref", "-q", "HEAD"]).then(text => text.trim(), () => ""),
    mapGit(cwd, ["for-each-ref", "--format=%(refname)", "refs/heads/main", "refs/heads/master", "refs/remotes/*/HEAD", "refs/remotes/*/main", "refs/remotes/*/master"]),
  ]);
  if (!head) return mapHead(cwd);
  // On the trunk itself this leaves its upstream: what is not pushed yet.
  const trunk = refs.split("\n").filter(ref => ref && ref !== own);
  const fork = trunk.length ? (await mapGit(cwd, ["merge-base", "HEAD", ...trunk]).catch(() => "")).trim() : "";
  return /^[a-f0-9]{40,64}$/.test(fork) ? fork : head;
}

export async function mapFiles(cwd: string, base: string, common?: string, writes?: readonly string[]): Promise<{ files: MapFile[]; more: number; repoRevision: string }> {
  const [numstat, changes, { ranges }] = await Promise.all([
    mapGit(cwd, ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "--numstat", "-z", base, "--"]),
    mapGit(cwd, ["ls-files", "--others", "--exclude-standard", "-z", "--deleted", "-t"], LIST_LIMIT),
    mapRanges(cwd, [base], RANGE_LIMIT),
  ]);
  // Workers launched at different commits compare on one: each range moves onto the common launch commit's lines.
  const shift = common && common !== base && ranges.size ? await mapRanges(cwd, [common, base], Infinity, [...ranges.keys()]) : undefined;
  // Only the bot's own row is scoped to recorded writes. Apply that scope before
  // counting or reading untracked files so unrelated paths consume no preview budget.
  const key = (path: string) => process.platform === "win32" || process.platform === "darwin" ? path.toLowerCase() : path;
  const own = writes && new Set(writes.map(key));
  const include = (path: string) => !own || own.has(key(path));
  // ls-files tags unstaged deletions, but staged removals have left the index.
  const pathHash = createHash("sha256").update(base).update(changes).update("\0");
  const files: MapFile[] = [];
  for (const line of numstat.split("\0").filter(Boolean)) {
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(line);
    if (!match) continue;
    const path = match[3];
    const added = Number(match[1]) || 0;
    const deleted = !added && await lstat(resolve(cwd, path)).then(() => false, () => true);
    pathHash.update(deleted ? "D " : "M ").update(path).update("\0");
    if (include(path)) {
      const file: MapFile = { path, added, removed: Number(match[2]) || 0 };
      if (match[1] === "-") file.binary = true;
      if (deleted) file.deleted = true;
      const lines = ranges.get(file.path)?.map(launch);
      const moved = shift?.ranges.get(file.path);
      // A failed or cut-off move would publish launch lines as common ones.
      if (lines && !file.binary && shift?.complete !== false) file.ranges = moved ? lines.map(([start, end]) => [onto(start, moved, false), onto(end, moved, true)]) : lines;
      files.push(file);
    }
  }
  const fresh: string[] = [];
  for (const entry of changes.split("\0")) {
    if (!entry.startsWith("? ")) continue;
    const path = entry.slice(2);
    if (include(path)) fresh.push(path);
  }
  let shown = 0;
  for (let bytes = 0; shown < Math.min(fresh.length, NEW_FILES); shown++) {
    bytes += fresh[shown].length;
    if (bytes > NEW_BYTES) break;
    try {
      const file = await addedFile(cwd, fresh[shown]);
      if (!file.binary) file.ranges = [[1, Math.max(1, file.added)]];
      files.push(file);
    } catch {}
  }
  return { files, more: fresh.length - shown, repoRevision: pathHash.digest("hex") };
}

type Hunk = [start: number, count: number, at: number, length: number];

const launch = ([start, count]: Hunk): [number, number] => [start, count ? start + count - 1 : start];

function onto(line: number, hunks: Hunk[], end: boolean) {
  let shift = 0;
  for (const [start, count, at, length] of hunks) {
    if (line < (length ? at : at + 1)) break;
    if (line < at + length) return end && count ? start + count - 1 : start;
    shift += count - length;
  }
  return line + shift;
}

async function mapRanges(cwd: string, revs: string[], limit: number, paths: string[] = []): Promise<{ ranges: Map<string, Hunk[]>; complete: boolean }> {
  let patch = "";
  let complete = true;
  try { patch = await mapGit(cwd, ["-c", "core.quotePath=false", "diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "--src-prefix=a/", "--dst-prefix=b/", "--unified=0", ...revs, "--", ...paths]); }
  catch (error) {
    complete = false;
    const partial = z.object({ code: z.literal("ERR_CHILD_PROCESS_STDIO_MAXBUFFER"), stdout: z.string() }).safeParse(error);
    if (partial.success) patch = partial.data.stdout;
  }
  const ranges = new Map<string, Hunk[]>();
  let file: Hunk[] | undefined;
  let old = "";
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --git ")) { file = undefined; old = ""; continue; }
    if (line.startsWith("--- ")) { old = line.slice(4).replace(/\t$/, ""); continue; }
    if (line.startsWith("+++ ")) {
      const path = (line.slice(4) === "/dev/null" ? old : line.slice(4)).replace(/\t$/, "");
      file = /^[ab]\//.test(path) ? [] : undefined;
      if (file) ranges.set(path.slice(2), file);
      continue;
    }
    // Launch-side lines, so two workers off one base compare; a pure insert sits after its line.
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? /.exec(line);
    if (hunk && file && file.length < limit) file.push([Number(hunk[1]), hunk[2] === undefined ? 1 : Number(hunk[2]), Number(hunk[3]), hunk[4] === undefined ? 1 : Number(hunk[4])]);
  }
  return { ranges, complete };
}

export async function mapWalkFiles(cwd: string, limit = WALK_LIMIT): Promise<{ paths: string[]; partial?: true }> {
  const paths: string[] = [];
  const queue = [""];
  let seen = 0;
  while (queue.length && seen < limit) {
    const dir = queue.shift()!;
    const entries = (await readdir(resolve(cwd, dir), { withFileTypes: true }).catch(() => [])).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    for (const entry of entries) {
      if (++seen > limit) break;
      const path = dir ? `${dir}/${entry.name}` : entry.name;
      if (entry.isFile() || entry.isSymbolicLink()) paths.push(path);
      else if (entry.isDirectory() && entry.name !== ".git" && entry.name !== "node_modules") queue.push(path);
    }
  }
  return seen > limit || queue.length ? { paths, partial: true } : { paths };
}

export async function mapRepoFiles(cwd: string): Promise<string[]> {
  const args = ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--deleted", "-t"];
  const entries = (await mapGit(cwd, args, LIST_LIMIT)).split("\0").filter(Boolean);
  // Git emits both the cached entry and an R entry for an unstaged deletion.
  const paths = new Set<string>();
  for (const entry of entries) {
    const path = entry.slice(2);
    if (entry.startsWith("R ")) paths.delete(path);
    else paths.add(path);
  }
  return [...paths];
}

interface MapLatest { path?: string; at: number }

/** Finds the newest edit and stamps each file. `revision` names this read. */
export async function latestMapFile(cwd: string, files: readonly MapFile[], fork: string, revision: string): Promise<MapLatest> {
  const times = await Promise.all(files.map(async file => {
    const path = resolve(cwd, file.path);
    const info = await stat(path).catch(() => lstat(path)).catch(() => null);
    const at = info?.mtimeMs ?? 0;
    // A tool can put the old edit time back, but not the change time. A submodule's folder keeps both, and a whole-second
    // time may come from a disk too coarse to tell two writes apart: those count as changed on every read.
    const sure = !info || (info.isFile() && at % 1000 !== 0);
    file.stamp = createHash("sha256").update([fork, info?.size, at, info?.ctimeMs, info?.ino, sure ? "" : revision].join("\0")).digest("base64url").slice(0, 12);
    return at;
  }));
  let latest: MapLatest = { at: 0 };
  files.forEach((file, i) => { if (!latest.path || times[i]! > latest.at) latest = { path: file.path, at: times[i]! }; });
  return latest;
}

export function mapDiffLines(patch: string, totalLines?: number, limit = MAP_LINE_LIMIT): MapDiff {
  const lines: MapDiffLine[] = [];
  let oldLine = 1;
  let newLine = 1;
  let hunk = false;
  let capped = false;
  for (const text of patch.split("\n")) {
    const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
    if (header) {
      const start = Number(header[1]);
      const count = start - oldLine;
      if (count > 0) lines.push({ kind: "fold", text: "", count, line: newLine });
      oldLine = start;
      newLine = Number(header[2]);
      hunk = true;
      continue;
    }
    if (!hunk || !/^[ +-]/.test(text)) continue;
    if (lines.length >= limit) { capped = true; break; }
    const kind = text[0] === "+" ? "add" : text[0] === "-" ? "remove" : "context";
    lines.push({ kind, text: text.slice(1, 2001), line: kind === "remove" ? oldLine : newLine });
    if (text.length > 2001) capped = true;
    if (kind !== "add") oldLine++;
    if (kind !== "remove") newLine++;
  }
  if (!capped && totalLines !== undefined && totalLines >= newLine) lines.push({ kind: "fold", text: "", count: totalLines - newLine + 1, line: newLine });
  return { lines, capped, binary: /^(?:Binary files |GIT binary patch)/m.test(patch) };
}

const COMMIT_DIFF = ["diff-tree", "--root", "--diff-merges=first-parent", "--no-commit-id", "--no-renames"];

export async function mapCommitFiles(cwd: string, sha: string): Promise<MapFile[]> {
  const [numstat, gone] = await Promise.all([
    mapGit(cwd, [...COMMIT_DIFF, "-r", "--numstat", "-z", sha, "--"]),
    mapGit(cwd, [...COMMIT_DIFF, "-r", "--diff-filter=D", "--name-only", "-z", sha, "--"]),
  ]);
  const deleted = new Set(gone.split("\0"));
  return numstat.split("\0").filter(Boolean).flatMap(line => {
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(line);
    return match ? [{ path: match[3], added: Number(match[1]) || 0, removed: Number(match[2]) || 0, ...match[1] === "-" && { binary: true }, ...deleted.has(match[3]) && { deleted: true } }] : [];
  });
}

export async function mapCommitBlob(cwd: string, sha: string, path: string): Promise<Buffer> {
  return gitBytes(cwd, [...NO_COMMANDS, "cat-file", "blob", `${sha}:${path}`], LIST_LIMIT);
}

const lineLimit = (lines = MAP_LINE_LIMIT) => Math.min(WHOLE_LIMIT, Math.max(MAP_LINE_LIMIT, lines));

export async function mapCommitDiff(cwd: string, sha: string, path: string, upTo?: number): Promise<MapDiff> {
  const patch = await mapGit(cwd, [...COMMIT_DIFF, "-p", "--no-color", "--no-ext-diff", "--no-textconv", sha, "--", path]);
  return mapDiffLines(patch.split("\ndiff --git ", 1)[0], undefined, lineLimit(upTo));
}

export async function mapFileDiff(cwd: string, base: string, file: MapFile, whole = false, upTo?: number): Promise<MapDiff> {
  const limit = whole ? WHOLE_LIMIT : lineLimit(upTo);
  if (file.binary) return { lines: [], binary: true };
  const tracked = (await mapGit(cwd, ["ls-files", "--error-unmatch", "--", file.path]).catch(() => "")).length > 0;
  // A removed tracked file is absent from the index after git rm.
  const existed = tracked || (await mapGit(cwd, ["ls-tree", "-z", base, "--", file.path])).length > 0;
  if (existed) {
    try {
      const [patch, total] = await Promise.all([
        mapGit(cwd, ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", whole ? "--unified=1000000" : "--unified=3", base, "--", file.path]),
        addedFile(cwd, file.path).then(file => file.added, () => undefined),
      ]);
      // A deleted file's pathspec also matches its replacement directory.
      const own = patch.split("\ndiff --git ", 1)[0];
      // A mode-only change has no hunks, so the whole file is read below.
      if (!whole || total === undefined || /^@@ /m.test(own)) return mapDiffLines(own, total, limit);
    } catch (error) {
      const partial = z.object({ code: z.literal("ERR_CHILD_PROCESS_STDIO_MAXBUFFER"), stdout: z.string() }).safeParse(error);
      if (partial.success) return { ...mapDiffLines(partial.data.stdout.split("\ndiff --git ", 1)[0], undefined, limit), capped: true };
      throw error;
    }
  }
  const added = await fileText(cwd, file.path);
  const lines = added.text.replace(/\n$/, "").split("\n");
  return { binary: added.binary, capped: added.capped || lines.length > limit || lines.some(line => line.length > 2000),
    lines: added.binary || !added.text ? [] : lines.slice(0, limit).map((text, index) => ({ kind: existed ? "context" : "add", text: text.slice(0, 2000), line: index + 1 })) };
}
