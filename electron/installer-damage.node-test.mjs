import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { closeSync, constants as fsConstants, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, relative } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const build = fileURLToPath(new URL("../build", import.meta.url));
const cached = (group, entry) => {
  const base = join(process.env.LOCALAPPDATA ?? "", "electron-builder", "Cache", group);
  const found = existsSync(base) && readdirSync(base).find((name) => existsSync(join(base, name, entry)));
  return found ? join(base, found, entry) : null;
};
const makensis = cached("nsis-3.0.4.1", "Bin/makensis.exe");
const plugins = cached("nsis-resources-3.4.1", "plugins/x86-unicode");
const zip = cached("7zip@1.0.0", "bin/7za.exe");
const skip = process.platform !== "win32" || !makensis || !plugins || !zip ? "needs electron-builder's NSIS on Windows" : false;

const EXE = "WinkTest.exe";
const FILES = [EXE, "ffmpeg.dll", "icudtl.dat", "locales/ko.pak", "resources/app.asar", "resources/server/index.js"];
const text = (version, name) => (version + ":" + name + ":").padEnd(600, ".");
const home = skip ? "" : mkdtempSync(join(tmpdir(), "wink-setup-이 소'영-"));
after(() => home && rmSync(home, { recursive: true, force: true }));

function put(dir, name, body) {
  mkdirSync(dirname(join(dir, name)), { recursive: true });
  writeFileSync(join(dir, name), body);
}
function run(command, args, cwd) {
  const out = spawnSync(command, args, { cwd, windowsHide: true, encoding: "utf8", env: { ...process.env, PATH: dirname(process.execPath) + delimiter + process.env.PATH } });
  assert.equal(out.status, 0, out.error?.message ?? out.stdout + out.stderr);
}

// electron-builder's install section in short: its own macros around the two files under test, with its old uninstaller as one RMDir.
const SCRIPT = String.raw`Unicode true
RequestExecutionLevel user
SilentInstall silent
Name "WinkSetupTest"
OutFile "wink-setup-test.exe"
!include LogicLib.nsh
!addplugindir "@plugins"
!define PRODUCT_NAME "WinkSetupTest"
!define APP_EXECUTABLE_FILENAME "WinkTest.exe"
!define UNINSTALL_FILENAME "Uninstall WinkTest.exe"
!define VERSION "1.0.1"
!define APP_64 "@home\app.7z"
!define BUILD_RESOURCES_DIR "@home\build"
!define isUpdated '@{FileExists} "$EXEDIR\update.flag"'
!define isForceRun '@{FileExists} "$EXEDIR\force.flag"'
Var appExe
Var launchLink
Var newStartMenuLink
Var newDesktopLink
Var keepShortcuts
LangString appCannotBeClosed 1033 "busy"
LangString appRunning 1033 "running"
LangString appClosing 1033 "closing"
LangString uninstallFailed 1033 "uninstall failed"
!macro quitSuccess
  SetErrorLevel 0
  Quit
!macroend
!macro extractUsing7za FILE
!macroend
!include "@home\build\installer.nsh"
Function uninstallResult
  StrCpy $R0 0
  ClearErrors
  IfFileExists "$EXEDIR\uninstall-fails.flag" 0 +2
  StrCpy $R0 2
  IfFileExists "$EXEDIR\uninstall-gone.flag" 0 +2
  SetErrors
  !insertmacro customUnInstallCheck
FunctionEnd
Section
  InitPluginsDir
  StrCpy $INSTDIR "$EXEDIR\app"
  StrCpy $appExe "$INSTDIR\WinkTest.exe"
  StrCpy $launchLink "$appExe"
  StrCpy $newStartMenuLink "$EXEDIR\menu.lnk"
  StrCpy $newDesktopLink "$EXEDIR\desktop.lnk"
  StrCpy $keepShortcuts "false"
  !insertmacro customCheckAppRunning
  @{if} @{isUpdated}
  @{andIfNot} @{FileExists} "$EXEDIR\uninstall-*.flag"
    SetOutPath $TEMP
    RMDir /r "$INSTDIR"
  @{endIf}
  Call uninstallResult
  IfFileExists "$EXEDIR\cut.flag" 0 +2
  Quit
  SetOutPath $INSTDIR
  !insertmacro extractUsing7za "$EXEDIR\archive.7z"
  IfFileExists "$EXEDIR\late.flag" 0 +2
  Delete "$INSTDIR\resources\app.asar"
  IfFileExists "$EXEDIR\hold.flag" 0 +2
  FileOpen $R9 "$R8\resources\app.asar" r
  IfFileExists "$EXEDIR\hold-exe.flag" 0 +2
  FileOpen $R9 "$R8\WinkTest.exe" r
  IfFileExists "$EXEDIR\hold-mark.flag" 0 +2
  FileOpen $R6 "$R8\~wink-old" r
  !insertmacro customInstall
  !insertmacro quitSuccess
SectionEnd
`;

let compiled = false;
function compile() {
  if (compiled) return;
  for (const name of readdirSync(build).filter((name) => /\.(?:nsh|mjs)$/.test(name))) {
    const source = readFileSync(join(build, name), "utf8").replaceAll("Software\\Microsoft\\Windows\\CurrentVersion\\RunOnce", "Software\\WinkSetupTest");
    put(join(home, "build"), name, source);
  }
  for (const name of FILES) put(join(home, "win-unpacked"), name, text("new", name));
  const script = SCRIPT.replaceAll("@{", "$" + "{").replaceAll("@home", home).replaceAll("@plugins", plugins);
  put(home, "setup.nsi", "\ufeff" + script);
  run(makensis, ["/V2", "/WX", "setup.nsi"], home);
  compiled = true;
}

let count = 0;
/** A folder with a setup, its packed app and, for an update, the old version. */
function pc({ flags = [], lost, short = {} } = {}) {
  compile();
  const dir = join(home, "pc" + ++count);
  const pack = (gone, cut = {}, extra = {}) => {
    rmSync(join(dir, "source"), { recursive: true, force: true });
    rmSync(join(dir, "archive.7z"), { force: true });
    for (const name of FILES) if (name !== gone) put(join(dir, "source"), name, cut[name] ?? text("new", name));
    for (const [name, body] of Object.entries(extra)) put(join(dir, "source"), name, body);
    run(zip, ["a", "-t7z", "-mx=1", join(dir, "archive.7z"), "*"], join(dir, "source"));
  };
  pack(lost, short);
  for (const flag of flags) put(dir, flag + ".flag", "");
  if (flags.includes("update")) for (const name of [...FILES, "Uninstall WinkTest.exe", "only-old.dll"]) put(join(dir, "app"), name, text("old", name));
  copyFileSync(join(home, "wink-setup-test.exe"), join(dir, "wink-setup-test.exe"));
  const app = join(dir, "app");
  const has = (version) => FILES.every((name) => existsSync(join(app, name)) && readFileSync(join(app, name), "utf8") === text(version, name));
  return {
    dir, app, has, pack,
    flag: (name, on = true) => on ? put(dir, name + ".flag", "") : rmSync(join(dir, name + ".flag")),
    setup: () => spawnHidden(join(dir, "wink-setup-test.exe"), dir).closed,
    leftovers: () => readdirSync(dir).filter((name) => name.startsWith("app.wink-old")),
  };
}

before(() => { if (!skip) compile(); });

describe("installer damage and rollback", { skip, concurrency: 4 }, () => {
for (const kind of ["folder", "file"]) for (const [what, options, status, version] of [
  ["first install", {}, 0, "new"],
  ["update", { flags: ["update"] }, 0, "new"],
  ["failed update", { flags: ["update"], lost: EXE }, 2, "old"],
]) test(`a ${what} leaves a ${kind} named like the backup alone`, async () => {
  const it = pc(options);
  const mine = kind === "file" ? "app.wink-old" : "app.wink-old/notes/keep.txt";
  put(it.dir, mine, "my notes");
  assert.equal(await it.setup(), status);
  assert.equal(readFileSync(join(it.dir, mine), "utf8"), "my notes");
  assert.ok(it.has(version));
  assert.deepEqual(it.leftovers(), ["app.wink-old"]);
});

test("a backup left by an update that was cut off brings the old version back, and a good update clears it", async () => {
  const it = pc({ flags: ["update", "cut"] });
  put(it.dir, "app.wink-old/keep.txt", "my notes");
  await it.setup();
  assert.ok(!existsSync(join(it.app, EXE)));
  it.flag("cut", false);
  it.pack("ffmpeg.dll");
  // The new files of the second try were cut off as well.
  put(it.app, EXE, "half");
  put(it.app, "resources/app.asar", "half");
  it.pack(EXE);
  assert.equal(await it.setup(), 2);
  assert.ok(it.has("old"));
  assert.ok(existsSync(join(it.app, "only-old.dll")));
  it.pack();
  assert.equal(await it.setup(), 0);
  assert.ok(it.has("new"));
  assert.deepEqual(it.leftovers(), ["app.wink-old"]);
  assert.equal(readFileSync(join(it.dir, "app.wink-old/keep.txt"), "utf8"), "my notes");
});

test("an old file held during the clean-up goes with the next setup", async () => {
  const it = pc({ flags: ["update", "hold"] });
  for (let i = 0; i < 3; i += 1) {
    assert.equal(await it.setup(), 0);
    assert.ok(it.has("new"));
    assert.deepEqual(it.leftovers(), ["app.wink-old"]);
  }
  it.flag("hold", false);
  assert.equal(await it.setup(), 0);
  assert.ok(it.has("new"));
  assert.deepEqual(it.leftovers(), []);
});

test("nine old versions a scanner held stop no update and go once they are free", async () => {
  const it = pc({ flags: ["update"] });
  const held = [];
  try {
    for (let i = 1; i < 10; i += 1) {
      const exe = i % 2 === 0;
      it.flag(exe ? "hold-exe" : "hold");
      assert.equal(await it.setup(), 0);
      it.flag(exe ? "hold-exe" : "hold", false);
      const [name] = it.leftovers().filter((name) => !held.some((file) => file.name === name));
      held.push({ name, fd: openSync(join(it.dir, name, exe ? EXE : "resources/app.asar"), fsConstants.O_RDWR | EXCLUSIVE) });
    }
  } finally {
    for (const { fd } of held) closeSync(fd);
  }
  assert.equal(it.leftovers().length, 9);
  assert.equal(await it.setup(), 0);
  assert.ok(it.has("new"));
  assert.deepEqual(it.leftovers(), []);
});

test("an old program a scanner held never comes back, also when it holds the mark", async () => {
  for (const flags of [["hold-exe", "hold-mark"], ["hold-exe"]]) {
    const it = pc({ flags: ["update", ...flags] });
    assert.equal(await it.setup(), 0);
    for (const flag of flags) it.flag(flag, false);
    it.pack(EXE);
    const old = join(it.dir, "app.wink-old");
    const held = flags.length === 1 ? openSync(join(old, readdirSync(old).find((name) => name.startsWith("~"))), fsConstants.O_RDWR | EXCLUSIVE) : null;
    try {
      assert.equal(await it.setup(), 2);
    } finally {
      if (held !== null) closeSync(held);
    }
    assert.ok(it.has("new"));
    it.pack();
    assert.equal(await it.setup(), 0);
    assert.ok(it.has("new"));
    assert.deepEqual(it.leftovers(), []);
  }
});

test("an update that cannot back the old version up leaves it in place", async () => {
  const it = pc({ flags: ["update"], lost: EXE });
  const held = openSync(join(it.app, "resources/app.asar"), "r");
  try {
    assert.equal(await it.setup(), 2);
  } finally {
    closeSync(held);
  }
  assert.ok(it.has("old"));
  assert.deepEqual(it.leftovers(), []);
});

for (const [what, options] of [
  ["a program file is missing", { lost: "ffmpeg.dll" }],
  ["a program file is removed after it was unpacked", { flags: ["late"] }],
  ["the program is cut short", { short: { [EXE]: "M" } }],
  ["a program file is empty", { short: { "resources/server/index.js": "" } }],
]) test(`setup never ends well while ${what}`, async () => {
  const first = pc(options);
  assert.equal(await first.setup(), 2);
  const update = pc({ ...options, flags: [...options.flags ?? [], "update"] });
  assert.equal(await update.setup(), 2);
  assert.ok(update.has("old"));
  assert.deepEqual(update.leftovers(), []);
});

test("the old version comes back when its uninstaller fails or is gone", async () => {
  const fails = pc({ flags: ["update", "uninstall-fails"] });
  assert.equal(await fails.setup(), 2);
  assert.ok(fails.has("old"));
  const gone = pc({ flags: ["update", "uninstall-gone"], lost: EXE });
  assert.equal(await gone.setup(), 2);
  assert.ok(gone.has("old"));
  gone.pack();
  assert.equal(await gone.setup(), 0);
  assert.ok(gone.has("new"));
  assert.deepEqual([...fails.leftovers(), ...gone.leftovers()], []);
});
});

const OLD_FILES = [...FILES, "Uninstall WinkTest.exe", "only-old.dll"].sort();
const NEW_ONLY = { "000-only-new.dll": text("new", "000-only-new.dll"), "000-only-new-dir/extra.bin": text("new", "000-only-new-dir/extra.bin") };
const EXCLUSIVE = 0x10000000;
const tick = () => new Promise((resolve) => setImmediate(resolve));

function treeFiles(root, base = root) {
  let out = [];
  let entries;
  try { entries = readdirSync(root, { withFileTypes: true }); } catch { return out; }
  for (const entry of entries) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) out.push(...treeFiles(full, base));
    else if (entry.isFile()) out.push(relative(base, full).replaceAll("\\", "/"));
  }
  return out.sort();
}

function uniqueDiskBytes(roots) {
  const seen = new Set();
  let total = 0;
  const walk = (root) => {
    let entries;
    try { entries = readdirSync(root, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = join(root, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        try {
          const st = statSync(full, { bigint: true });
          if (seen.has(st.ino)) continue;
          seen.add(st.ino);
          total += Number(st.size);
        } catch { /* moved or removed while scanning */ }
      }
    }
  };
  for (const root of roots) walk(root);
  return total;
}

function spawnHidden(exe, cwd, env = process.env) {
  const child = spawn(exe, ["/S"], { cwd, env, windowsHide: true, stdio: "ignore" });
  const closed = new Promise((resolve) => child.once("close", (code) => resolve(code)));
  return { child, closed };
}

test("an update of a 50 MB app moves unpacked files instead of keeping three full copies on disk", { skip }, async (t) => {
  compile();
  const bigHome = join(home, "big");
  const blobNames = Array.from({ length: 50 }, (_, i) => `resources/blob-${String(i).padStart(2, "0")}.bin`);
  const oldChunk = Buffer.alloc(1024 * 1024, 0x4f);
  const newChunk = Buffer.alloc(1024 * 1024, 0x4e);
  for (const name of FILES) put(join(bigHome, "win-unpacked"), name, text("new", name));
  for (const name of blobNames) put(join(bigHome, "win-unpacked"), name, newChunk);
  const script = SCRIPT
    .replaceAll("@{", "$" + "{")
    .replaceAll("@home\\build", join(home, "build"))
    .replaceAll("@home", bigHome)
    .replaceAll("@plugins", plugins);
  put(bigHome, "setup.nsi", "\ufeff" + script);
  run(makensis, ["/V2", "/WX", "setup.nsi"], bigHome);

  const dir = join(bigHome, "pc");
  const tempDir = join(dir, "tmp");
  mkdirSync(tempDir, { recursive: true });
  run(zip, ["a", "-t7z", "-mx=1", join(dir, "archive.7z"), "*"], join(bigHome, "win-unpacked"));
  for (const name of [...FILES, "Uninstall WinkTest.exe"]) put(join(dir, "app"), name, text("old", name));
  for (const name of blobNames) put(join(dir, "app"), name, oldChunk);
  put(dir, "update.flag", "");
  copyFileSync(join(bigHome, "wink-setup-test.exe"), join(dir, "wink-setup-test.exe"));

  const { child, closed } = spawnHidden(join(dir, "wink-setup-test.exe"), dir, { ...process.env, TEMP: tempDir, TMP: tempDir });
  let done = false;
  void closed.then(() => { done = true; });
  let peak = 0;
  try {
    while (!done) {
      const backups = readdirSync(dir).filter((name) => name.startsWith("app.wink-old")).map((name) => join(dir, name));
      peak = Math.max(peak, uniqueDiskBytes([join(dir, "app"), ...backups, tempDir]));
      await tick();
    }
  } finally {
    if (child.exitCode === null && child.pid) try { process.kill(child.pid, "SIGKILL"); } catch {}
  }
  const status = await closed;
  const peakMiB = peak / (1024 * 1024);
  t.diagnostic(`50 MiB update peak disk use: ${peakMiB.toFixed(2)} MiB (${peak} bytes)`);
  assert.equal(status, 0);
  assert.ok(FILES.every((name) => readFileSync(join(dir, "app", name), "utf8") === text("new", name)));
  assert.equal(readFileSync(join(dir, "app", blobNames[0]))[0], 0x4e);
  assert.deepEqual(readdirSync(dir).filter((name) => name.startsWith("app.wink-old")), []);
  assert.ok(peakMiB < 120, `expected <= 2 copies (< 120 MiB), measured ${peakMiB.toFixed(2)} MiB`);
});

describe("mid-move rollback", { skip }, () => {
test("an update killed by process id while files move still brings the old version back whole with no new file left", async () => {
  const it = pc({ flags: ["update"] });
  const many = Object.fromEntries(Array.from({ length: 600 }, (_, i) => [`move-${String(i).padStart(3, "0")}.bin`, text("new", `move-${i}`)]));
  it.pack(undefined, {}, { ...NEW_ONLY, ...many });
  const tempDir = join(it.dir, "tmp");
  mkdirSync(tempDir, { recursive: true });

  const { child, closed } = spawnHidden(join(it.dir, "wink-setup-test.exe"), it.dir, { ...process.env, TEMP: tempDir, TMP: tempDir });
  let done = false;
  void closed.then(() => { done = true; });
  let killedMidMove = false;
  try {
    // Wait until backup and old uninstaller have cleared app completely.
    while (!done) {
      let entries = [];
      try { entries = readdirSync(it.app); } catch {}
      if (entries.length === 0) break;
      await tick();
    }
    while (!done) {
      let entries = [];
      try { entries = readdirSync(it.app); } catch {}
      if (entries.length > 0 && child.pid) {
        try { process.kill(child.pid, "SIGKILL"); } catch {}
        killedMidMove = true;
        break;
      }
      await tick();
    }
  } finally {
    if (child.exitCode === null && child.pid) try { process.kill(child.pid, "SIGKILL"); } catch {}
  }
  await closed;
  assert.ok(killedMidMove, "expected setup to start moving files before kill");
  assert.ok(existsSync(join(it.dir, "app.wink-old", EXE)), "expected backup to exist after mid-move kill");
  assert.ok(readdirSync(it.app).length > 0, "expected partial new files in app after mid-move kill");
  // Ensure a new-only file and the new exe are present in app if kill landed before either moved.
  put(it.app, "000-only-new.dll", text("new", "000-only-new.dll"));
  put(it.app, EXE, text("new", EXE));

  it.flag("uninstall-gone");
  it.pack(EXE, {}, NEW_ONLY);
  assert.equal(await it.setup(), 2);
  assert.ok(it.has("old"));
  assert.deepEqual(treeFiles(it.app), OLD_FILES);
  assert.deepEqual(it.leftovers(), []);
});

test("an update stopped mid-move by a file held open brings the old version back whole with no new file left", async () => {
  const it = pc({ flags: ["update", "cut"] });
  await it.setup();
  assert.ok(!existsSync(join(it.app, EXE)));
  it.flag("cut", false);
  it.flag("uninstall-gone");
  it.pack(undefined, {}, NEW_ONLY);
  mkdirSync(it.app, { recursive: true });
  let held = openSync(join(it.app, "ffmpeg.dll"), fsConstants.O_CREAT | fsConstants.O_RDWR | EXCLUSIVE);
  const release = () => {
    if (held === null) return;
    closeSync(held);
    held = null;
  };
  const { child, closed } = spawnHidden(join(it.dir, "wink-setup-test.exe"), it.dir);
  let done = false;
  void closed.then(() => { done = true; });
  let sawMovedNew = false;
  let status;
  try {
    while (!done) {
      if (!sawMovedNew && existsSync(join(it.app, "000-only-new.dll"))) sawMovedNew = true;
      if (sawMovedNew && (!existsSync(join(it.app, "000-only-new.dll")) || existsSync(join(it.app, "only-old.dll")))) {
        release();
        break;
      }
      await tick();
    }
    status = await closed;
  } finally {
    release();
    if (child.exitCode === null && child.pid) try { process.kill(child.pid, "SIGKILL"); } catch {}
  }
  assert.ok(sawMovedNew, "expected other new files to move before hitting the held file");
  assert.equal(status, 2);
  assert.ok(it.has("old"));
  assert.deepEqual(treeFiles(it.app), OLD_FILES);
  assert.deepEqual(it.leftovers(), []);
});

test("an update hitting an existing target restores the old version with no new file left, and overwritable targets copy through", async () => {
  // Blocking target (a directory where ffmpeg.dll must land): aborts and restores old whole with no new files.
  const blocked = pc({ flags: ["update", "cut"] });
  await blocked.setup();
  assert.ok(!existsSync(join(blocked.app, EXE)));
  blocked.flag("cut", false);
  blocked.flag("uninstall-gone");
  blocked.pack(undefined, {}, NEW_ONLY);
  put(blocked.app, "ffmpeg.dll/blocker.txt", "in the way");
  assert.equal(await blocked.setup(), 2);
  assert.ok(blocked.has("old"));
  assert.deepEqual(treeFiles(blocked.app), OLD_FILES);
  assert.deepEqual(blocked.leftovers(), []);

  // Overwritable existing target file: move skips it, CopyFiles overwrites it, update finishes cleanly.
  const existing = pc({ flags: ["update", "cut"] });
  await existing.setup();
  assert.ok(!existsSync(join(existing.app, EXE)));
  existing.flag("cut", false);
  existing.flag("uninstall-gone");
  existing.pack();
  put(existing.app, "ffmpeg.dll", "stale");
  assert.equal(await existing.setup(), 0);
  assert.ok(existing.has("new"));
  assert.deepEqual(existing.leftovers(), []);
});

test("late damage after move still restores the old version with no new file left", async () => {
  const it = pc({ flags: ["update", "late"] });
  it.pack(undefined, {}, NEW_ONLY);
  assert.equal(await it.setup(), 2);
  assert.ok(it.has("old"));
  assert.deepEqual(treeFiles(it.app), OLD_FILES);
  assert.deepEqual(it.leftovers(), []);
});
});
