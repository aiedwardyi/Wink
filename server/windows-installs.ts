// First installs and updates on Windows without a script: virus scanners end a PowerShell that fetches one and runs it.
// Each does what its maker's own install.ps1 does, with the same files in the same places.
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants, createWriteStream } from "node:fs";
import { lstat, mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { z } from "zod";
import type { FirstInstall, UpdateFailure, UpdateProgress } from "../shared/provider-update.ts";
import { junction } from "./junction.ts";

const CLAUDE = "https://downloads.claude.ai/claude-code-releases";
const CODEX = "https://releases.openai.com/codex";
const AGY = "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests";
/** Git installs from here; it has no updates in Wink. */
export const GIT_RELEASE = "https://api.github.com/repos/git-for-windows/git/releases/latest";
const MB = 1024 * 1024;
/** libuv's UV_FS_O_EXLOCK, which Node does not name: nobody else can open the file, as FileShare.None in Codex's script. */
const EXCLUSIVE = 0x10000000;

/** The maker's list or files are not as Wink knows them: only his own script knows the way then. */
export class UnknownList extends Error {}
class WrongChecksum extends Error {}
class Stalled extends Error { stalled = true; }

export interface WindowsJob {
  id: string; signal: AbortSignal; env: NodeJS.ProcessEnv; arm: boolean;
  home: string; local: string; temp: string;
  /** How long nothing may move, a scanner may hold a new file, and a hold may last that nobody sees. */
  stall: number; hold: number; unseen: number;
  /** Runs a program hidden and answers with its output; any exit but 0 rejects. */
  run(command: string, args: string[], how?: { cwd: string }): Promise<string>;
  say(line: string): void;
  show(progress: UpdateProgress, download?: FirstInstall["download"], left?: number): void;
  addPath(dir: string): Promise<void>;
  /** What must not stay when the install ends. */
  halves: Set<string>;
}

/** An address that is gone leads to the maker's script, a server that refuses or is down does not. */
async function reach(url: string, init: RequestInit) {
  const response = await fetch(url, init);
  if (response.ok && !(response.redirected && !response.url.startsWith("https:"))) return response;
  await response.body?.cancel();
  if (response.ok) throw new Error(url + " leads to an address without https");
  throw new ([404, 410].includes(response.status) ? UnknownList : Error)(url + " answered " + response.status);
}

const there = (path: string) => lstat(path).then(() => true, () => false);

async function ask<T>(job: WindowsJob, url: string, read: (body: string) => T): Promise<T> {
  job.say("> " + url);
  let body: string;
  try {
    body = await (await reach(url, { signal: AbortSignal.any([job.signal, AbortSignal.timeout(30_000)]) })).text();
  } catch (error) {
    job.signal.throwIfAborted();
    // A scanner or company that reads along signs with its own certificate: Windows trusts it, Node does not.
    const code = error instanceof Error && error.cause instanceof Error && "code" in error.cause ? String(error.cause.code) : "";
    throw /CERT|VERIFY/.test(code) ? new UnknownList(url + " " + code) : error;
  }
  try {
    return read(body);
  } catch (error) {
    throw error instanceof WrongChecksum ? error : new UnknownList(url + " reads unlike before");
  }
}

/** Tries a second address like the maker's script. */
async function either<T>(job: WindowsJob, urls: string[], get: (url: string) => Promise<T>): Promise<T> {
  const errors: unknown[] = [];
  for (const url of urls) {
    try { return await get(url); } catch (error) {
      if (error instanceof Stalled) throw error;
      errors.push(error);
    }
    job.signal.throwIfAborted();
  }
  throw errors.find((error) => error instanceof WrongChecksum) ?? errors.find((error) => error instanceof UnknownList) ?? errors.at(-1);
}

const HELD = ["EPERM", "EACCES", "EBUSY"];
const codeOf = (error: Error) => "code" in error ? String(error.code) : "";

/** Whether another program has this file, or one in this folder, open. */
export async function held(signal: AbortSignal, ...paths: string[]) {
  const files = await Promise.all(paths.map((path) => readdir(path, { recursive: true, withFileTypes: true }).then((all) => all.filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name)), () => [path])));
  for (const file of files.flat()) {
    signal.throwIfAborted();
    const code = await open(file, constants.O_RDONLY | EXCLUSIVE).then((own) => own.close().then(() => ""), codeOf);
    if (HELD.includes(code)) return true;
  }
  return false;
}

/** A scanner holds a new program while it looks at it, V3 a big one for long and one file after another. Not every hold shows to "held". */
export async function onceFree<T>(job: Pick<WindowsJob, "signal" | "hold" | "unseen">, path: string | string[], work: () => Promise<T>, codes = [...HELD, "UNKNOWN"]): Promise<T> {
  const until = Date.now() + job.hold;
  for (let since = 0, busy = false; ;) {
    job.signal.throwIfAborted();
    try { return await work(); } catch (error) {
      job.signal.throwIfAborted();
      if (!(error instanceof Error)) throw error;
      since ||= Date.now();
      // UNKNOWN is a start that Windows refuses for good.
      const patience = !codes.includes(codeOf(error)) ? 0 : codeOf(error) === "UNKNOWN" ? 2000 : job.unseen;
      if (Date.now() >= Math.min(until, since + patience)) throw busy && patience ? Object.assign(error, { reason: "blocked" satisfies UpdateFailure }) : error;
    }
    await delay(250, undefined, { signal: job.signal });
    while (Date.now() < until && await held(job.signal, ...[path].flat())) {
      busy = true;
      since = Date.now();
      await delay(250, undefined, { signal: job.signal });
    }
  }
}

export const place = (job: Pick<WindowsJob, "signal" | "hold" | "unseen">, from: string, to: string | (() => Promise<string>)) => onceFree(job, typeof to === "string" ? [from, to] : from, async () => rename(from, typeof to === "string" ? to : await to()).catch(async (error) => {
  throw codeOf(error) === "ENOENT" && !await there(from) ? Object.assign(new Error(from + " was taken away"), { reason: "blocked" satisfies UpdateFailure }) : error;
}));

const activeParts = new Set<string>();

/** Under its final name only once its checksum is right. */
async function download(job: WindowsJob, { url, to, digest, version, size, algorithm = "sha256" }: {
  url: string; to: string; digest: string; version: string; size?: number; algorithm?: string;
}) {
  const dir = dirname(to), part = to + ".wink-" + job.id + ".part", partLock = part + ".lock";
  await mkdir(dir, { recursive: true });
  // Hold a sibling lock across the gap between stream close and rename so another install never sweeps this .part file.
  const holdLock = await open(partLock, constants.O_CREAT | constants.O_RDWR | EXCLUSIVE);
  activeParts.add(part);
  try {
    for (const name of await readdir(dir)) {
      const full = join(dir, name);
      if (/\.wink-[\w-]+\.part$/.test(name) && !activeParts.has(full) && !await held(job.signal, full, full + ".lock")) {
        await rm(full, { force: true }).catch(() => {});
        await rm(full + ".lock", { force: true }).catch(() => {});
      } else if (/\.wink-[\w-]+\.part\.lock$/.test(name) && !activeParts.has(full.slice(0, -5)) && !await held(job.signal, full)) {
        await rm(full, { force: true }).catch(() => {});
      }
    }
    job.say("> " + url);
    job.show({ stage: "download" });
    const hash = createHash(algorithm), still = new AbortController();
    const stop = () => still.abort(new Stalled("The download stopped"));
    let done = 0, total = 0, timer = setTimeout(stop, job.stall);
    try {
      const signal = AbortSignal.any([job.signal, still.signal]);
      const response = await reach(url, { signal, headers: { "accept-encoding": "identity" } });
      total = size ?? (response.headers.has("content-encoding") ? 0 : Number(response.headers.get("content-length")));
      job.halves.add(part);
      await pipeline(response.body ?? [], async function* (body: AsyncIterable<Uint8Array>) {
        for await (const bytes of body) {
          clearTimeout(timer);
          timer = setTimeout(stop, job.stall);
          hash.update(bytes);
          done += bytes.length;
          if (total) job.show({ stage: "download", percent: Math.min(99, Math.floor(done / total * 100)) },
            { version, done: Math.floor(done / MB), total: Math.round(total / MB) }, Math.max(0, total - done));
          yield bytes;
        }
      }, createWriteStream(part), { signal });
    } catch (error) {
      still.signal.throwIfAborted();
      throw error;
    } finally {
      clearTimeout(timer);
    }
    if (total && done < total) throw new Error("The download ended early");
    job.show({ stage: "install" });
    if (hash.digest("hex") !== digest.toLowerCase()) throw new WrongChecksum("The download is damaged: its checksum is wrong");
    job.signal.throwIfAborted();
    job.halves.add(to);
    await place(job, part, to);
  } finally {
    activeParts.delete(part);
    await holdLock.close().catch(() => {});
    await rm(partLock, { force: true }).catch(() => {});
  }
}

const sha256 = z.string().regex(/^[0-9a-f]{64}$/i);
const claudeList = z.object({ platforms: z.record(z.string(), z.unknown()) }), claudeFile = z.object({ checksum: sha256, size: z.int().positive().optional() });

async function claude(job: WindowsJob, first: boolean) {
  const version = await ask(job, CLAUDE + "/latest", (body) => z.string().regex(/^\d+\.\d+\.\d+(-[\w.]+)?$/).parse(body.trim()));
  const platform = job.arm ? "win32-arm64" : "win32-x64";
  const { checksum, size } = await ask(job, CLAUDE + "/" + version + "/manifest.json", (body) => claudeFile.parse(claudeList.parse(JSON.parse(body)).platforms[platform]));
  const downloads = join(job.home, ".claude", "downloads");
  const program = join(downloads, "claude-" + version + "-" + platform + ".exe");
  await locked(job, join(downloads, "install.lock"), async () => {
    await download(job, { url: CLAUDE + "/" + version + "/" + platform + "/claude.exe", to: program, digest: checksum, size, version });
    job.say("Setting up Claude Code...");
    // An update cut off near its end leaves the new version there, and the installer then calls it done without putting it in place.
    const cutOff = !first && await there(join(job.home, ".local", "share", "claude", "versions", version));
    await job.run(program, ["install", "latest", ...(cutOff ? ["--force"] : [])]);
  });
}

const codexList = z.object({ tag_name: z.string(), assets: z.array(z.object({ name: z.string(), digest: z.string().nullish() })) });
const CODEX_VERSION = /^rust-v(\d+\.\d+\.\d+(?:-alpha(?:\.\d+){0,2}|-beta(?:\.\d+)?)?)$/;
const CODEX_FILES = ["codex-package.json", "bin/codex.exe", "bin/codex-code-mode-host.exe", "codex-path/rg.exe",
  "codex-resources/codex-command-runner.exe", "codex-resources/codex-windows-sandbox-setup.exe"];

async function codexWhole(dir: string) {
  const about = await readFile(join(dir, "codex-package.json"), "utf8").catch(() => "");
  const files = /"execServer"\s*:/.test(about) ? [...CODEX_FILES, "bin/codex-exec-server.exe"] : CODEX_FILES;
  return (await Promise.all(files.map((name) => stat(join(dir, name)).then((file) => file.isFile(), () => false)))).every(Boolean);
}

async function locked(job: WindowsJob, path: string, work: () => Promise<void>) {
  await mkdir(dirname(path), { recursive: true });
  const until = Date.now() + job.stall;
  const take = () => open(path, constants.O_CREAT | constants.O_RDWR | EXCLUSIVE).catch((error) => {
    if (!HELD.includes(codeOf(error))) throw error;
    if (Date.now() > until) throw new Stalled("Another install does not end");
  });
  let lock = await take();
  for (; !lock; lock = await take()) await delay(250, undefined, { signal: job.signal });
  try { await work(); } finally { await lock.close(); }
}

async function codex(job: WindowsJob) {
  const target = job.arm ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc";
  const packed = "codex-package-" + target + ".tar.gz", sums = "codex-package_SHA256SUMS";
  const root = join(job.env.CODEX_HOME?.trim() || join(job.home, ".codex"), "packages", "standalone");
  const bin = job.env.CODEX_INSTALL_DIR?.trim() || join(job.local, "Programs", "OpenAI", "Codex", "bin");
  const releases = join(root, "releases"), current = join(root, "current");
  const { version, sumsDigest } = await either(job, [CODEX + "/channels/latest", "https://api.github.com/repos/openai/codex/releases/latest"], (url) => ask(job, url, (body) => {
    const list = codexList.parse(JSON.parse(body));
    const digest = list.assets.find(({ name }) => name === sums)?.digest;
    // Without a package the script takes another one, from npm.
    if (!list.assets.some(({ name }) => name === packed)) throw new Error("no package");
    return { version: z.string().parse(CODEX_VERSION.exec(list.tag_name)?.[1]), sumsDigest: sha256.parse(digest?.replace(/^sha256:/, "")).toLowerCase() };
  }));
  const from = (name: string) => [CODEX + "/releases/" + version + "/" + name, "https://github.com/openai/codex/releases/download/rust-v" + version + "/" + name];
  const release = version + "-" + target, dir = join(releases, release);
  const answers = async (program: string) => {
    const said = await job.run(program, ["--version"]).catch(() => "");
    job.signal.throwIfAborted();
    // A warning can stand behind it.
    return said.split("\n").some((line) => /([0-9][0-9A-Za-z.+-]*)\s*$/.exec(line)?.[1] === version);
  };
  await locked(job, join(root, "install.lock"), async () => {
    await mkdir(releases, { recursive: true });
    for (const name of await readdir(releases)) if (name.startsWith(".staging.")) await rm(join(releases, name), { recursive: true, force: true }).catch(() => {});
    if (!(await codexWhole(dir) && await answers(join(dir, "bin", "codex.exe")))) {
      const digest = await either(job, from(sums), (url) => ask(job, url, (body) => {
        if (createHash("sha256").update(body).digest("hex") !== sumsDigest) throw new WrongChecksum(sums + " is damaged");
        return sha256.parse(body.split(/\r?\n/).map((line) => line.trim().split(/\s+/)).find(([, name]) => name === packed)?.[0]);
      }));
      const staging = join(releases, ".staging." + release + "." + job.id), unpacked = join(staging, "package");
      job.halves.add(staging);
      await mkdir(unpacked, { recursive: true });
      await either(job, from(packed), (url) => download(job, { url, to: join(staging, packed), digest, version }));
      // By relative names: tar reads a folder's name in the code page of the PC.
      await job.run(join(job.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe"), ["-xzf", packed, "-C", "package"], { cwd: staging });
      if (!await codexWhole(unpacked)) throw new UnknownList("The package of Codex holds other files than before");
      await rm(dir, { recursive: true, force: true, maxRetries: 5 });
      await place(job, unpacked, dir);
      if (!await answers(join(dir, "bin", "codex.exe"))) throw new Error("Codex does not answer with version " + version);
    }
    await junction(current, dir, releases);
    const mark = join(root, "auto-update-version");
    const next = mark + ".tmp." + job.id;
    job.halves.add(next);
    await writeFile(next, release);
    await place(job, next, mark);
    await mkdir(dirname(bin), { recursive: true });
    await junction(bin, join(current, "bin"), root);
    await job.run(join(bin, "codex.exe"), ["--version"]);
  });
  await job.addPath(bin);
}

const agyList = z.object({ version: z.string(), url: z.url({ protocol: /^https$/ }), sha512: z.string().regex(/^[0-9a-f]{128}$/i) });

async function agy(job: WindowsJob) {
  const program = join(job.local, "agy", "bin", "agy.exe");
  // It updates itself, and its script leaves one that is there.
  if (await there(program)) return job.say("'agy.exe' is already installed at " + program);
  const list = await ask(job, AGY + "/windows_" + (job.arm ? "arm64" : "amd64") + ".json", (body) => agyList.parse(JSON.parse(body)));
  const staged = join(job.local, "antigravity", "staging", "agy-" + job.id + ".exe");
  await download(job, { url: list.url, to: staged, digest: list.sha512, version: list.version, algorithm: "sha512" });
  await locked(job, join(job.local, "antigravity", "install.lock"), async () => {
    await mkdir(dirname(program), { recursive: true });
    // Another run was faster: its program stays.
    if (await there(program)) return;
    await place(job, staged, program);
    // Stopped before it is set up, it would count as installed.
    job.halves.add(program);
    await job.run(program, ["install"]).catch((error) => {
      job.signal.throwIfAborted();
      throw error;
    });
    if (!await there(program)) throw Object.assign(new Error(program + " was taken away"), { reason: "blocked" satisfies UpdateFailure });
    job.halves.delete(program);
  });
}

const gitList = z.object({ assets: z.array(z.looseObject({ name: z.string() })) });
const gitFile = z.object({ name: z.string(), browser_download_url: z.url({ protocol: /^https$/ }), digest: z.string().regex(/^sha256:[0-9a-f]{64}$/i), size: z.int().positive().optional() });

/** Git's usual installer asks for an administrator, the portable one of the same release does not.
 * It counts only once the unpacked folder has its final name. A folder "Git" without Git is somebody else's and stays. */
async function git(job: WindowsJob, beside: boolean) {
  const programs = join(job.local, "Programs"), freshName = "Git-new-" + job.id, fresh = join(programs, freshName);
  const wanted = job.arm ? /^PortableGit-.*-arm64\.7z\.exe$/ : /^PortableGit-.*-64-bit\.7z\.exe$/;
  const file = await ask(job, GIT_RELEASE, (body) => gitFile.parse(gitList.parse(JSON.parse(body)).assets.find(({ name }) => wanted.test(name))));
  const program = join(job.temp, "Git-new-" + job.id + ".exe");
  await download(job, { url: file.browser_download_url, to: program, digest: file.digest.slice(7), size: file.size, version: /\d+\.\d+\.\d+/.exec(file.name)?.[0] ?? "" });
  job.halves.add(fresh);
  job.say("> " + file.name + " -y -o" + freshName);
  await mkdir(programs, { recursive: true });
  // By relative name: PortableGit never has to parse spaces, Korean letters or apostrophes in -o.
  await job.run(program, ["-y", "-o" + freshName], { cwd: programs });
  // As the usual installer sets it: the portable one opens a window to choose at the first push.
  const helper = () => job.run(join(fresh, "cmd", "git.exe"), ["config", "--system", "credential.helper", "manager"]);
  // It starts a second git.exe, and says only by its exit code 1 that a scanner holds that one.
  await onceFree(job, fresh, helper, ["1"]);
  job.signal.throwIfAborted();
  // Another install can have taken the name while this one unpacked.
  await place(job, fresh, async () => join(programs, beside || await there(join(programs, "Git")) ? "Git-wink-" + job.id : "Git"));
}

/** What installs this AI without a script; none for an AI that only its maker's script can install. */
export function windowsInstaller(kind: string, { first, beside }: { first: boolean; beside: boolean }): ((job: WindowsJob) => Promise<void>) | undefined {
  return kind === "claudeAgent" ? (job) => claude(job, first) : kind === "codex" ? codex : kind === "antigravityAgent" && first ? agy
    : kind === "git" ? (job) => git(job, beside) : undefined;
}

let edits: Promise<unknown> = Promise.resolve();
/** Each edit reads the whole PATH and writes it back: two at once would drop one entry. */
export function editPath<T>(work: () => Promise<T>): Promise<T> {
  const mine = edits.then(work);
  edits = mine.catch(() => {});
  return mine;
}

/** The PATH in what reg.exe exports; null when there is none yet. */
export function exportedPath(text: string): { type: string; value: string } | null {
  if (!/^"Path"=/im.test(text)) return null;
  const plain = /^"Path"="((?:[^"\\]|\\.)*)"/im.exec(text);
  if (plain) return { type: "REG_SZ", value: plain[1]!.replace(/\\(.)/g, "$1") };
  const bytes = /^"Path"=hex\(2\):([0-9a-f,\\\s]*)/im.exec(text);
  if (!bytes) throw new Error("The PATH reads unlike before");
  return { type: "REG_EXPAND_SZ", value: Buffer.from(bytes[1]!.replace(/[^0-9a-f]/gi, ""), "hex").toString("utf16le").replace(/\0+$/, "") };
}

/** The PATH with this folder on it; null when it is there already. "ahead" puts it first, as Codex's script does. */
export function pathWith(dir: string, value: string, machine: string, env: NodeJS.ProcessEnv, ahead: "always" | "new" | false): string | null {
  const bare = (entry: string) => entry.replace(/%([^%]+)%/g, (all, name: string) => env[name] ?? all).replace(/\\+$/, "").toLowerCase();
  const parts = value.split(";").filter(Boolean), same = (entry: string) => bare(entry) === bare(dir);
  if (ahead === "always") return parts.length && same(parts[0]!) ? null : [dir, ...parts.filter((entry) => !same(entry))].join(";");
  if (parts.some(same) || (!ahead && machine.split(";").some(same))) return null;
  return (ahead ? [dir, ...parts] : [...parts, dir]).join(";");
}

const USER_KEY = "HKCU\\Environment", MACHINE_KEY = "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment";
const run = promisify(execFile);
/** Lets programs outside Wink find this folder. */
export async function putOnUserPath(dir: string, ahead: "always" | "new" | false = false) {
  // The registry is the real person's, also while a made-up home stands in for theirs.
  if (userInfo().homedir.toLowerCase() !== homedir().toLowerCase()) return;
  const read = async (key: string) => {
    // Only its file keeps every letter: printed, reg.exe turns those outside the PC's code page into question marks.
    const file = join(tmpdir(), "wink-path-" + randomUUID() + ".reg");
    try {
      await run("reg.exe", ["export", key, file, "/y"], { windowsHide: true });
      return exportedPath(await readFile(file, "utf16le"));
    } finally { await rm(file, { force: true }); }
  };
  await editPath(async () => {
    const user = await read(USER_KEY);
    const next = pathWith(dir, user?.value ?? "", (await read(MACHINE_KEY))?.value ?? "", process.env, ahead);
    if (next === null) return;
    await run("reg.exe", ["add", USER_KEY, "/v", "Path", "/t", user?.type ?? "REG_EXPAND_SZ", "/d", next, "/f"], { windowsHide: true });
    // reg.exe tells no program about it, setx.exe does.
    await run("setx.exe", ["WINK_PATH_NEWS", "1"], { windowsHide: true });
    await run("reg.exe", ["delete", USER_KEY, "/v", "WINK_PATH_NEWS", "/f"], { windowsHide: true });
  });
}
