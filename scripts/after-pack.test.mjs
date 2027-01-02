import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import afterPack, { validateMacLocales, validateNodePtyConpty, validateOrtNative } from "./after-pack.mjs";
import { OWN_FILES } from "./build-windows-own.mjs";
import { LICENSE_FILES } from "./cua-linux-release.mjs";

const temporaryDirectories = [];

function fixture() {
  const appOutDir = fs.mkdtempSync(path.join(os.tmpdir(), "omb-after-pack-"));
  temporaryDirectories.push(appOutDir);
  const resources = path.join(appOutDir, "resources");
  const cua = path.join(resources, "cua-linux-x64");
  const licenses = path.join(cua, "licenses");
  fs.mkdirSync(licenses, { recursive: true, mode: 0o775 });
  for (const directory of [appOutDir, resources, cua, licenses]) fs.chmodSync(directory, 0o775);
  for (const name of ["cua-driver", "cua-cursor-theme", "release.json"]) {
    fs.writeFileSync(path.join(cua, name), "fixture", { mode: 0o664 });
    fs.chmodSync(path.join(cua, name), 0o664);
  }
  for (const name of LICENSE_FILES) {
    fs.writeFileSync(path.join(licenses, name), "fixture", { mode: 0o664 });
    fs.chmodSync(path.join(licenses, name), 0o664);
  }
  return { appOutDir, resources, cua, licenses };
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

describe.skipIf(process.platform === "win32")("Linux afterPack permissions", () => {
  it("repairs every packaged CUA ancestor and resource mode", async () => {
    const { appOutDir, resources, cua, licenses } = fixture();

    await afterPack({ electronPlatformName: "linux", appOutDir });

    for (const directory of [appOutDir, resources, cua, licenses]) {
      expect(fs.lstatSync(directory).mode & 0o777).toBe(0o755);
    }
    for (const name of ["cua-driver", "cua-cursor-theme"]) {
      expect(fs.lstatSync(path.join(cua, name)).mode & 0o777).toBe(0o755);
    }
    expect(fs.lstatSync(path.join(cua, "release.json")).mode & 0o777).toBe(0o644);
    for (const name of fs.readdirSync(licenses)) {
      expect(fs.lstatSync(path.join(licenses, name)).mode & 0o777).toBe(0o644);
    }
  });

  it("fails closed when the runtime root is replaced by a symlink", async () => {
    const { appOutDir, cua } = fixture();
    const replacement = path.join(appOutDir, "replacement");
    fs.mkdirSync(replacement);
    fs.rmSync(cua, { recursive: true });
    fs.symlinkSync(replacement, cua, "dir");
    await expect(afterPack({ electronPlatformName: "linux", appOutDir })).rejects.toThrow(
      "must be a real directory",
    );
  });

  it("fails closed when the release manifest is missing", async () => {
    const { appOutDir, cua } = fixture();
    fs.unlinkSync(path.join(cua, "release.json"));
    await expect(afterPack({ electronPlatformName: "linux", appOutDir })).rejects.toThrow();
  });

  it("leaves non-Linux package modes unchanged", async () => {
    const { appOutDir, cua } = fixture();
    await afterPack({ electronPlatformName: "darwin", appOutDir });
    expect(fs.lstatSync(cua).mode & 0o777).toBe(0o775);
    expect(fs.lstatSync(path.join(cua, "cua-driver")).mode & 0o777).toBe(0o664);
  });
});

describe("Windows ConPTY resources", () => {
  it("requires the native module and bundled ConPTY helpers when present", async () => {
    const { appOutDir, resources } = fixture();
    const release = path.join(resources, "terminal", "node-pty", "build", "Release");
    const conpty = path.join(release, "conpty");
    fs.mkdirSync(conpty, { recursive: true });
    for (const file of [path.join(release, "conpty.node"), path.join(conpty, "conpty.dll"), path.join(conpty, "OpenConsole.exe")]) {
      fs.writeFileSync(file, "fixture");
    }

    await afterPack({ electronPlatformName: "win32", appOutDir });
    fs.unlinkSync(path.join(conpty, "conpty.dll"));
    await expect(afterPack({ electronPlatformName: "win32", appOutDir })).rejects.toThrow("conpty.dll");
  });

  it("lets only the kept conpty.node and the maker's other files out", async () => {
    const { resources } = fixture();
    const root = path.join(resources, "terminal", "node-pty");
    const release = path.join(root, "build", "Release");
    const prebuilds = path.join(root, "prebuilds", "win32-x64");
    fs.mkdirSync(path.join(release, "conpty"), { recursive: true });
    fs.mkdirSync(prebuilds, { recursive: true });
    for (const name of ["conpty.dll", "OpenConsole.exe"]) fs.writeFileSync(path.join(release, "conpty", name), "fixture");
    fs.copyFileSync(path.join(OWN_FILES, "conpty.node"), path.join(release, "conpty.node"));
    const maker = ["pty.node", "conpty_console_list.node", "winpty.dll", "winpty-agent.exe"];
    for (const name of maker) {
      await expect(validateNodePtyConpty(resources, "win32", true)).rejects.toThrow(name);
      fs.writeFileSync(path.join(prebuilds, name), "fixture");
    }
    await validateNodePtyConpty(resources, "win32", true);
    for (const name of maker) {
      fs.writeFileSync(path.join(release, name), "fixture");
      await expect(validateNodePtyConpty(resources, "win32", true)).rejects.toThrow(`second build of the maker's files: ${name}`);
      fs.unlinkSync(path.join(release, name));
    }
    fs.appendFileSync(path.join(release, "conpty.node"), "x");
    await expect(validateNodePtyConpty(resources, "win32", true)).rejects.toThrow("not the kept one");
  });

  it("lets only the kept give-way.dll and point-ask.exe out", async () => {
    const { appOutDir, resources } = fixture();
    for (const name of ["give-way.dll", "point-ask.exe"]) {
      fs.copyFileSync(path.join(OWN_FILES, name), path.join(resources, name));
      await afterPack({ electronPlatformName: "win32", appOutDir });
      fs.appendFileSync(path.join(resources, name), "x");
      await expect(afterPack({ electronPlatformName: "win32", appOutDir })).rejects.toThrow(name);
      fs.unlinkSync(path.join(resources, name));
    }
  });

  it("rejects symlinked terminal ancestry", async () => {
    const { appOutDir, resources } = fixture();
    const terminal = path.join(resources, "terminal");
    const target = path.join(appOutDir, "terminal-target");
    fs.mkdirSync(target);
    fs.symlinkSync(target, terminal, "junction");
    await expect(afterPack({ electronPlatformName: "win32", appOutDir })).rejects.toThrow("real directory");
  });

  it("rejects a symlinked node-pty build directory", async () => {
    const { appOutDir, resources } = fixture();
    const root = path.join(resources, "terminal", "node-pty");
    const release = path.join(root, "build-target", "Release", "conpty");
    fs.mkdirSync(release, { recursive: true });
    for (const file of [path.join(release, "..", "conpty.node"), path.join(release, "conpty.dll"), path.join(release, "OpenConsole.exe")]) {
      fs.writeFileSync(file, "fixture");
    }
    fs.symlinkSync(path.join(root, "build-target"), path.join(root, "build"), "junction");
    await expect(afterPack({ electronPlatformName: "win32", appOutDir })).rejects.toThrow("real directory");
  });
});

describe("macOS permission prompt text", () => {
  it("requires Korean prompt text in the app and the dictation helper on a real mac build", async () => {
    const { resources } = fixture();
    const app = path.join(resources, "ko.lproj");
    const helper = path.join(resources, "OpenMausBot Speech.app", "Contents", "Resources", "ko.lproj");
    await expect(validateMacLocales(resources, "darwin", true)).rejects.toThrow();
    fs.mkdirSync(app, { recursive: true });
    fs.writeFileSync(path.join(app, "InfoPlist.strings"), "fixture");
    await expect(validateMacLocales(resources, "darwin", true)).rejects.toThrow();
    fs.mkdirSync(helper, { recursive: true });
    fs.writeFileSync(path.join(helper, "InfoPlist.strings"), "fixture");
    await validateMacLocales(resources, "darwin", true);
    await validateMacLocales(path.join(resources, "missing"), "win32", true);
  });
});

describe("native voice runtime resources", () => {
  it("requires unpacked onnxruntime-node binaries on Windows x64 and both Mac arches", async () => {
    for (const [platform, arch, lib] of [
      ["win32", 1, "onnxruntime.dll"],
      ["darwin", 3, "libonnxruntime.1.23.2.dylib"],
      ["darwin", 1, "libonnxruntime.1.23.2.dylib"],
    ]) {
      const { resources } = fixture();
      const archName = arch === 3 ? "arm64" : "x64";
      const root = path.join(resources, "server", "tts", "local", "ort-native");
      const dist = path.join(root, "dist");
      const bin = path.join(root, "bin", "napi-v6", platform, archName);
      await expect(validateOrtNative(resources, platform, arch, true)).rejects.toThrow();
      fs.mkdirSync(dist, { recursive: true });
      fs.mkdirSync(bin, { recursive: true });
      fs.writeFileSync(path.join(dist, "index.cjs"), "fixture");
      fs.writeFileSync(path.join(bin, "onnxruntime_binding.node"), "fixture");
      await expect(validateOrtNative(resources, platform, arch, true)).rejects.toThrow(lib);
      fs.writeFileSync(path.join(bin, lib), "fixture");
      if (platform === "win32") for (const runtime of ["msvcp140.dll", "msvcp140_1.dll", "vcruntime140.dll", "vcruntime140_1.dll"]) fs.writeFileSync(path.join(bin, runtime), "fixture");
      await validateOrtNative(resources, platform, arch, true);
    }
  });

  it("requires the Visual C++ runtime next to the Windows binding", async () => {
    const { resources } = fixture();
    const root = path.join(resources, "server", "tts", "local", "ort-native");
    const bin = path.join(root, "bin", "napi-v6", "win32", "x64");
    fs.mkdirSync(path.join(root, "dist"), { recursive: true });
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(root, "dist", "index.cjs"), "fixture");
    for (const name of ["onnxruntime_binding.node", "onnxruntime.dll"]) fs.writeFileSync(path.join(bin, name), "fixture");
    for (const runtime of ["msvcp140.dll", "msvcp140_1.dll", "vcruntime140.dll", "vcruntime140_1.dll"]) {
      await expect(validateOrtNative(resources, "win32", 1, true)).rejects.toThrow(runtime);
      fs.writeFileSync(path.join(bin, runtime), "fixture");
    }
    await validateOrtNative(resources, "win32", 1, true);
  });
});
