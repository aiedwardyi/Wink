import { open, realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, relative, resolve } from "node:path";
import type { MapRepo, ProjectDiff, ProjectFile } from "../shared/map-pane.ts";
import { mapGit, mapHead, mapRepoFiles, mapWalkFiles } from "./map-git.ts";

const PREVIEW_BYTES = 512 * 1024;

async function preview(root: string, name: string, limit: number): Promise<ProjectFile> {
  const file = await realpath(resolve(root, name));
  const inside = relative(root, file);
  if (!inside || inside.startsWith("..") || isAbsolute(inside) || inside.split(/[\\/]/).some(part => part.toLowerCase() === ".git")) throw new Error("Outside project");
  const info = await stat(file);
  if (!info.isFile()) throw new Error("Not a file");
  const handle = await open(file, "r");
  try {
    const buffer = Buffer.alloc(Math.min(info.size, limit));
    const { bytesRead } = await handle.read(buffer);
    const bytes = buffer.subarray(0, bytesRead);
    const binary = bytes.includes(0);
    return { name, binary, contents: binary ? "" : bytes.toString("utf8"), capped: !binary && info.size > bytesRead };
  } finally { await handle.close(); }
}

async function changes(root: string, head: string | null): Promise<ProjectDiff> {
  if (!head) return { git: false, patch: "", added: [], capped: false };
  let capped = false;
  const [patch, others] = await Promise.all([
    mapGit(root, ["-c", "core.quotePath=false", "diff", "--relative", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "--src-prefix=a/", "--dst-prefix=b/", head, "--", "."], PREVIEW_BYTES).catch(error => {
      if (error.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") throw error;
      capped = true;
      // Keep only complete file patches for the viewer.
      const partial = String(error.stdout);
      return partial.slice(0, Math.max(0, partial.lastIndexOf("\ndiff --git ")));
    }),
    mapGit(root, ["ls-files", "--others", "--exclude-standard", "-z"], 32 * 1024 * 1024),
  ]);
  const added: ProjectFile[] = [];
  let left = PREVIEW_BYTES;
  for (const name of others.split("\0")) {
    if (!name) continue;
    if (left <= 0 || added.length >= 100) { capped = true; break; }
    try {
      const file = await preview(root, name, left);
      left -= Buffer.byteLength(file.contents);
      added.push(file);
      capped ||= file.capped;
    } catch { capped = true; }
  }
  return { git: true, patch, added, capped };
}

export async function readProject(cwd: string, query: URLSearchParams, base?: string | null): Promise<MapRepo | ProjectDiff | ProjectFile> {
  const root = await realpath(cwd);
  const head = base === undefined ? await mapHead(root) : base;
  if (!query.has("files") && !query.has("path")) return changes(root, head);
  const listing = head ? { paths: await mapRepoFiles(root, true) } : await mapWalkFiles(root);
  const name = query.get("path");
  if (name === null) return { name: basename(root), ...listing };
  if (!listing.paths.includes(name)) throw new Error("No such project file");
  return preview(root, name, PREVIEW_BYTES);
}
