import { chmod, lstat, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { checkOwnFiles, OWN_FILES } from "./build-windows-own.mjs";
import { LICENSE_FILES } from "./cua-linux-release.mjs";
import {
  executableTarget,
  verifyCloudflaredExecutable,
} from "./prepare-cloudflared.mjs";

async function requireRealDirectory(directory, mode = 0o755) {
  const details = await lstat(directory);
  if (!details.isDirectory() || details.isSymbolicLink()) {
    throw new Error(`Package resource must be a real directory: ${directory}`);
  }
  if (mode !== undefined) await chmod(directory, mode);
}

async function requireRegularFile(file, mode) {
  const details = await lstat(file);
  if (!details.isFile() || details.isSymbolicLink()) {
    throw new Error(`Package resource must be a regular file: ${file}`);
  }
  if (mode !== undefined) await chmod(file, mode);
}

async function validateCloudflared(resources, platform, required) {
  const root = path.join(resources, "cloudflared");
  try {
    await lstat(root);
  } catch (error) {
    // Unit fixtures for the older CUA-only hook do not carry every packaged
    // resource. A real electron-builder context must fail closed because its
    // copier only warns when an extraResources `from` path is missing.
    if (error?.code === "ENOENT" && !required) return;
    throw error;
  }

  const unixMode = platform === "win32" ? undefined : 0o755;
  await requireRealDirectory(root, unixMode);
  const executable = path.join(root, platform === "win32" ? "cloudflared.exe" : "cloudflared");
  if (JSON.stringify(await readdir(root)) !== JSON.stringify([path.basename(executable)])) {
    throw new Error(`Unexpected entries in packaged cloudflared resource: ${root}`);
  }
  await requireRegularFile(executable, unixMode);
  const target = executableTarget(await readFile(executable));
  const allowed = {
    darwin: new Set(["darwin-arm64", "darwin-x64"]),
    linux: new Set(["linux-x64"]),
    win32: new Set(["win32-x64"]),
  }[platform];
  if (!allowed?.has(target)) {
    throw new Error(`Packaged ${platform} app contains the wrong cloudflared target: ${target}`);
  }
  verifyCloudflaredExecutable(executable, target);

  const licenses = path.join(resources, "licenses");
  await requireRealDirectory(licenses, unixMode);
  await requireRegularFile(
    path.join(licenses, "cloudflared-LICENSE.txt"),
    platform === "win32" ? undefined : 0o644,
  );
  await requireRegularFile(
    path.join(licenses, "cloudflared-README.md"),
    platform === "win32" ? undefined : 0o644,
  );
}

async function requireKeptFile(file) {
  await requireRegularFile(file);
  const kept = path.join(OWN_FILES, path.basename(file));
  if (!(await readFile(file)).equals(await readFile(kept))) throw new Error(`Packaged file is not the kept one: ${file} differs from ${kept}`);
}

const NODE_PTY_MAKER_FILES = ["pty.node", "conpty_console_list.node", "winpty.dll", "winpty-agent.exe"];

export async function validateOwnFiles(resources, platform, required, base) {
  if (platform !== "win32") return;
  if (required) checkOwnFiles(base);
  const names = await readdir(resources);
  for (const name of ["give-way.dll", "point-ask.exe"]) {
    if (required || names.includes(name)) await requireKeptFile(path.join(resources, name));
  }
}

export async function validateNodePtyConpty(resources, platform, required) {
  if (platform !== "win32") return;
  const terminal = path.join(resources, "terminal");
  try {
    await lstat(terminal);
  } catch (error) {
    if (error?.code === "ENOENT" && !required) return;
    throw error;
  }
  await requireRealDirectory(terminal);
  const root = path.join(terminal, "node-pty");
  try {
    await lstat(root);
  } catch (error) {
    if (error?.code === "ENOENT" && !required) return;
    throw error;
  }
  await requireRealDirectory(root);
  const build = path.join(root, "build");
  await requireRealDirectory(build);
  const release = path.join(build, "Release");
  const conpty = path.join(release, "conpty");
  await requireRealDirectory(release);
  await requireRealDirectory(conpty);
  await requireRegularFile(path.join(release, "conpty.node"));
  await requireRegularFile(path.join(conpty, "conpty.dll"));
  await requireRegularFile(path.join(conpty, "OpenConsole.exe"));
  const doubles = (await readdir(release)).filter((name) => /\.(?:node|dll|exe)$/i.test(name) && name !== "conpty.node");
  if (doubles.length) throw new Error(`Packaged terminal holds a second build of the maker's files: ${doubles.join(", ")}`);
  if (!required) return;
  await requireKeptFile(path.join(release, "conpty.node"));
  for (const name of NODE_PTY_MAKER_FILES) await requireRegularFile(path.join(root, "prebuilds", "win32-x64", name));
}

// macOS reads permission prompt text from each bundle's ko.lproj on a Korean Mac.
export async function validateMacLocales(resources, platform, required) {
  if (platform !== "darwin" || !required) return;
  await requireRegularFile(path.join(resources, "ko.lproj", "InfoPlist.strings"));
  await requireRegularFile(path.join(resources, "OpenMausBot Speech.app", "Contents", "Resources", "ko.lproj", "InfoPlist.strings"));
}

const WINDOWS_VC_RUNTIME = ["msvcp140.dll", "msvcp140_1.dll", "vcruntime140.dll", "vcruntime140_1.dll"];

export async function validateOrtNative(resources, platform, arch, required) {
  const root = path.join(resources, "server", "tts", "local", "ort-native");
  try {
    await lstat(root);
  } catch (error) {
    if (error?.code === "ENOENT" && !required) return;
    throw error;
  }
  const archName = arch === 3 || arch === "arm64" ? "arm64" : "x64";
  const binDir = path.join(root, "bin", "napi-v6", platform, archName);
  const unixMode = platform === "win32" ? undefined : 0o755;
  for (const dir of [root, path.join(root, "dist"), path.join(root, "bin"), path.join(root, "bin", "napi-v6"), path.join(root, "bin", "napi-v6", platform), binDir]) {
    await requireRealDirectory(dir, unixMode);
  }
  await requireRegularFile(path.join(root, "dist", "index.cjs"), platform === "win32" ? undefined : 0o644);
  await requireRegularFile(path.join(binDir, "onnxruntime_binding.node"), unixMode);
  const library = platform === "win32" ? "onnxruntime.dll"
    : platform === "darwin" ? "libonnxruntime.1.23.2.dylib"
    : "libonnxruntime.so.1";
  await requireRegularFile(path.join(binDir, library), unixMode);
  if (platform === "win32") for (const runtime of WINDOWS_VC_RUNTIME) await requireRegularFile(path.join(binDir, runtime));
}

// electron-builder normalizes copied resource directories to 0775. That is
// unsafe for a root-owned executable path after DEB/AppImage installation, so
// repair and revalidate the exact tree after resources are copied and before
// either artifact target is assembled.
export default async function afterPack(context) {
  const resources = context.packager?.getResourcesDir?.(context.appOutDir) ?? (
    context.electronPlatformName === "darwin"
      ? path.join(context.appOutDir, "Wink.app", "Contents", "Resources")
      : path.join(context.appOutDir, "resources")
  );
  await validateCloudflared(resources, context.electronPlatformName, Boolean(context.packager));
  await validateNodePtyConpty(resources, context.electronPlatformName, Boolean(context.packager));
  await validateMacLocales(resources, context.electronPlatformName, Boolean(context.packager));
  await validateOrtNative(resources, context.electronPlatformName, context.arch, Boolean(context.packager));
  await validateOwnFiles(resources, context.electronPlatformName, Boolean(context.packager));

  if (context.electronPlatformName !== "linux") return;

  const cuaRoot = path.join(resources, "cua-linux-x64");
  const licenses = path.join(cuaRoot, "licenses");
  for (const directory of [context.appOutDir, resources, cuaRoot, licenses]) {
    await requireRealDirectory(directory);
  }
  for (const executable of ["cua-driver", "cua-cursor-theme"]) {
    await requireRegularFile(path.join(cuaRoot, executable), 0o755);
  }
  await requireRegularFile(path.join(cuaRoot, "release.json"), 0o644);
  for (const license of LICENSE_FILES) {
    await requireRegularFile(path.join(licenses, license), 0o644);
  }
}
