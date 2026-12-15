import { execFileSync } from "node:child_process";
import { createWriteStream } from "node:fs";
import { access, copyFile, cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import cli from "t3/package.json" with { type: "json" };
import { verify } from "../lab/t3/runtime/release.mjs";
import { chatHtml, chatRuntime } from "../server/t3/platform.ts";

// The npm package is a launcher. Stage its pinned distribution at install time
// so a packaged desktop never needs a download or a user's CLI cache.
export async function prepareChat(runtime) {
  const { target, digest, binary, extension } = runtime;
  const name = `t3-${cli.version}-${target}`;
  const parent = resolve(import.meta.dirname, "../dist-native/chat");
  const dir = join(parent, name);
  try {
    await access(join(dir, binary));
    return dir;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  await mkdir(parent, { recursive: true });
  const staging = await mkdtemp(join(parent, "install-"));
  try {
    const archive = name + "." + extension;
    const url = `${cli.repository.url}/releases/download/v${cli.version}/${archive}`;
    const response = await fetch(url, { signal: AbortSignal.timeout(180000) });
    if (!response.ok) throw new Error(`Cannot download ${archive}: ${response.status}`);
    const file = join(staging, archive);
    await pipeline(response.body, createWriteStream(file));
    await verify(file, digest);
    const tar = process.platform === "win32" ? join(process.env.SystemRoot, "System32/tar.exe") : "tar";
    execFileSync(tar, ["-xf", file, "-C", staging], { windowsHide: true });
    await access(join(staging, name, binary));
    await rename(join(staging, name), dir);
    return dir;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

// The engine loads this file by its path, so it has to bring its siblings along.
export async function packageHook(file) {
  await build({
    entryPoints: [fileURLToPath(new URL("../server/t3/provider.cjs", import.meta.url))],
    outfile: file, bundle: true, platform: "node", format: "cjs", logLevel: "warning",
  });
}

export async function packageChat(resources, platform, arch) {
  const index = join(resources, "ui/index.html");
  const html = await readFile(index, "utf8");
  const target = chatHtml(html, platform, arch);
  if (html !== target) await writeFile(index, target);
  const runtime = chatRuntime(platform, arch);
  if (!runtime) return;
  const release = await prepareChat(runtime);
  // The builder's generic file filters drop nested native modules.
  await cp(release, join(resources, "chat"), { recursive: true, verbatimSymlinks: true });
  await packageHook(join(resources, "server/provider.cjs"));
  await copyFile(new URL("../lab/t3/T3-LICENSE", import.meta.url), join(resources, "licenses/T3-LICENSE.txt"));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const runtime = chatRuntime();
  if (runtime) await prepareChat(runtime);
}
