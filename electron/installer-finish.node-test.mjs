import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";

const source = readFileSync(new URL("../build/installer.nsh", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const macro = (name) => source.match(new RegExp(`!macro ${name}\\b[\\s\\S]*?!macroend`))?.[0] ?? "";
const finish = macro("winkStartThenClose");

/** Runs the macro's LogicLib with fakes for Windows, and returns the calls it made. */
function run({ silent = false, updated = false, admin = false, starts = true, windowAt = Infinity, endsAt = Infinity, startTick = 0 }) {
  const lines = finish.split("\n").map((line) => line.trim()).filter((line) => line && !/^(?:#|!macro)/.test(line));
  const vars = { $hwndparent: "setup", $launchLink: "Wink.lnk" };
  const calls = [];
  let look = 0;
  let tick = startTick;
  // A PC has hundreds of top windows, and each System call loads its plugin again.
  const windows = () => [...Array.from({ length: 300 }, (_, at) => `tray${at}`), "browser", "hidden", ...(look >= windowAt ? ["app"] : [])];
  const after = (list) => list[list.indexOf(vars.$4) + 1] ?? 0;
  const value = (word) => word in vars ? vars[word] : word;
  const holds = (text) => {
    if (text === "${Silent}") return silent;
    if (text === "${isUpdated}") return updated;
    const [left, sign, right] = text.split(" ");
    if (sign === ">=") return Number(value(left)) >= Number(value(right));
    if (sign === ">") return Number(value(left)) > Number(value(right));
    if (sign === "<=") return Number(value(left)) <= Number(value(right));
    if (sign === "<") return Number(value(left)) < Number(value(right));
    return (String(value(left)) === String(value(right))) === (sign === "==");
  };
  const end = (from, open, close) => {
    for (let at = from + 1, depth = 1; at < lines.length; at++) {
      if (open.test(lines[at])) depth++;
      if (close.test(lines[at]) && !--depth) return at;
    }
  };
  const system = (text) => {
    const name = text.match(/::(\w+)/)?.[1];
    if (name) calls.push(name);
    if (name === "IsUserAnAdmin") vars.$0 = admin ? 1 : 0;
    if (name === "ShellExecuteEx") vars.$1 = starts ? 1 : 0;
    if (text.startsWith("*$0(i, i")) vars.$2 = starts ? "process" : 0;
    if (name === "GetProcessId") vars.$3 = 7;
    if (name === "GetTickCount") {
      const reg = text.match(/\.r(\w+)/)?.[1];
      if (reg) vars[`$${reg}`] = tick | 0;
    }
    if (name === "FindWindowEx") vars.$4 = after(windows());
    if (name === "GetWindowThreadProcessId") vars.$5 = ["hidden", "app"].includes(vars.$4) ? 7 : 1;
    if (name === "IsWindowVisible") vars.$5 = vars.$4 === "app" ? 1 : 0;
    if (name === "GetForegroundWindow") vars.$5 = "setup";
    if (name === "WaitForSingleObject") {
      const waitMs = Number(text.match(/,\s*i\s+(\d+)\)/)?.[1] ?? 50);
      tick += waitMs;
      vars.$5 = ++look >= endsAt ? 0 : 258;
    }
    if (name === "IsWindow") vars.$5 = 1;
  };
  const loops = [];
  for (let at = 0, steps = 0; at < lines.length; at++) {
    assert.ok(steps++ < 1_000_000, "setup stays for good");
    const line = lines[at];
    const start = line.match(/^\$\{(if|ifNot)\} (.+)$/);
    if (start) {
      let yes = holds(start[2]) === (start[1] === "if");
      for (let more; (more = lines[at + 1].match(/^\$\{(andIf|andIfNot)\} (.+)$/)); at++) yes &&= holds(more[2]) === (more[1] === "andIf");
      if (!yes) at = end(at, /^\$\{if(?:Not)?\}/, /^\$\{endIf\}/);
    } else if (line === "${do}") loops.push(at);
    else if (line === "${loop}") at = loops.at(-1);
    else if (line === "${exitDo}") at = end(loops.pop(), /^\$\{do\}/, /^\$\{loop(?:While)?\}/);
    else if (line.startsWith("${loopWhile} ")) holds(line.slice(13)) ? (at = loops.at(-1)) : loops.pop();
    else if (line.startsWith("StrCpy ")) vars[line.split(" ")[1]] = Number(line.split(" ")[2]);
    else if (line.startsWith("IntOp ")) {
      const [, dst, left, op, right] = line.split(" ");
      vars[dst] = op === "-" ? (Number(value(left)) - Number(value(right))) | 0 : (Number(value(left)) + Number(value(right))) | 0;
    }
    else if (line.startsWith("System::Call '")) system(line.slice(14, -1));
    else if (line === 'FindWindow $4 "Chrome_WidgetWin_1" "" "" $4') vars.$4 = after(windows().filter((name) => !name.startsWith("tray")));
    else if (line === "HideWindow") calls.push("HideWindow");
    else if (line === "!insertmacro quitSuccess") return [...calls, "quit"];
    else if (line === "SetErrorLevel 2") calls.push("error");
    else if (line === "Quit") return [...calls, "quit"];
  }
  return calls;
}

test("setup stays until the app's own window is there, then goes under it", () => {
  assert.match(macro("customInstall"), /!insertmacro winkStartThenClose/);
  const calls = run({ windowAt: 40 });
  assert.equal(calls.filter((name) => name === "WaitForSingleObject").length, 40);
  assert.deepEqual(calls.slice(-5), ["GetForegroundWindow", "SetForegroundWindow", "CloseHandle", "HideWindow", "quit"]);
  assert.ok(calls.indexOf("HideWindow") > calls.lastIndexOf("IsWindowVisible"));
  assert.ok(calls.length < 40 * 10, "every look asks about every window on the PC, which took 12 s");
});

test("setup goes by itself when the app ends without a window or fails to start", () => {
  assert.deepEqual(run({ endsAt: 3 }).slice(-3), ["CloseHandle", "HideWindow", "quit"]);
  const never = run({ starts: false });
  assert.deepEqual(never.slice(-3), ["HideWindow", "error", "quit"]);
  assert.ok(!never.includes("WaitForSingleObject"));
});

test("setup ends at 90 s without killing the app if no window appears, and still waits 60 s on a slow PC", () => {
  const slow = run({ windowAt: 1200 });
  assert.equal(slow.filter((name) => name === "WaitForSingleObject").length, 1200);
  assert.deepEqual(slow.slice(-5), ["GetForegroundWindow", "SetForegroundWindow", "CloseHandle", "HideWindow", "quit"]);

  for (const startTick of [0, 0x7fff_ff00, 0xffff_ff00]) {
    const stuck = run({ windowAt: Infinity, endsAt: Infinity, startTick });
    const waits = stuck.filter((name) => name === "WaitForSingleObject").length;
    assert.ok(waits >= 1200 && waits <= 1800, `expected 60-90 s bound, got ${waits} waits (${waits * 50} ms)`);
    assert.deepEqual(stuck.slice(-3), ["CloseHandle", "HideWindow", "quit"]);
    assert.ok(!stuck.includes("TerminateProcess"));
    assert.ok(!stuck.includes("SetForegroundWindow"));
  }
});

test("every non-elevated install moves the unpacked files, elevated ones copy them, and extract never reports success without the app binary", () => {
  assert.match(macro("customCheckAppRunning"), /!include "\$\{BUILD_RESOURCES_DIR\}\\extract-by-move\.nsh"/);
  const read = (file) => readFileSync(file, "utf8").replace(/\r\n/g, "\n");
  const own = read(new URL("../build/extract-by-move.nsh", import.meta.url));
  const [, step] = own.match(/( {2}# winkMove\n[\s\S]*? {2}# winkMoveEnd\n)/) ?? [];
  assert.ok(step, "expected # winkMove ... # winkMoveEnd block");
  assert.doesNotMatch(step, /\$\{Silent\}|\$\{isUpdated\}/);
  assert.match(step, /IsUserAnAdmin[\s\S]*\$\{if\} \$R2 == 0/);
  assert.match(own, /Rename /);
  // Never jump straight to DoneExtract7za when 7z-out is empty or after an error-ignoring extract.
  assert.doesNotMatch(own, /IfFileExists "\$PLUGINSDIR\\7z-out\\\*\.\*" 0 DoneExtract7za/);
  assert.doesNotMatch(own, /\/SD IDRETRY/);
  assert.doesNotMatch(own, /Nsis7z::Extract "\$\{FILE\}"\n\s*Goto DoneExtract7za/);
  // Verify the app's files before finishing, prompt with NSIS's built-in translated FileError_NoIgnore, and exit non-zero on abort.
  assert.match(own, /\$\{FileExists\} "\$PLUGINSDIR\\7z-out\\\$\{APP_EXECUTABLE_FILENAME\}"/);
  assert.match(own, /VerifyExtract7za:[\s\S]*!insertmacro winkFindDamage[\s\S]*Goto DoneExtract7za/);
  assert.match(own, /MessageBox MB_RETRYCANCEL\|MB_ICONEXCLAMATION "\$\(\^FileError_NoIgnore\)" \/SD IDCANCEL/);
  assert.match(own, /AbortExtract7za:[\s\S]*!insertmacro winkGiveUp ""/);
  // On a failed update, restore the saved old install and relaunch when --force-run was requested.
  assert.match(macro("winkGiveUp"), /!insertmacro winkRestoreOldInstall[\s\S]*\$\{if\} \$\{isForceRun\}[\s\S]*Exec '"\$INSTDIR\\\$\{APP_EXECUTABLE_FILENAME\}"'[\s\S]*SetErrorLevel 2\n\s*Quit/);
  assert.match(macro("customInstall"), /!insertmacro winkFindDamage[\s\S]*!insertmacro winkGiveUp ""[\s\S]*DeleteRegValue/);
});

test("an update, a silent and an elevated setup keep the default finish", () => {
  assert.deepEqual(run({ updated: true }), []);
  assert.deepEqual(run({ silent: true }), []);
  assert.deepEqual(run({ silent: true, updated: true }), []);
  assert.deepEqual(run({ admin: true }), ["IsUserAnAdmin"]);
});
