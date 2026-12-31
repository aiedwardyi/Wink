import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";

const source = readFileSync(new URL("../build/installer.nsh", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const macro = (name) => source.match(new RegExp(`!macro ${name}\\b[\\s\\S]*?!macroend`))?.[0] ?? "";
const finish = macro("winkStartThenClose");

/** Runs the macro's LogicLib with fakes for Windows, and returns the calls it made. */
function run({ silent = false, updated = false, admin = false, starts = true, windowAt = Infinity, endsAt = Infinity }) {
  const lines = finish.split("\n").map((line) => line.trim()).filter((line) => line && !/^(?:#|!macro)/.test(line));
  const vars = { $hwndparent: "setup", $launchLink: "Wink.lnk" };
  const calls = [];
  let look = 0;
  // A PC has hundreds of top windows, and each System call loads its plugin again.
  const windows = () => [...Array.from({ length: 300 }, (_, at) => `tray${at}`), "browser", "hidden", ...(look >= windowAt ? ["app"] : [])];
  const after = (list) => list[list.indexOf(vars.$4) + 1] ?? 0;
  const value = (word) => word in vars ? vars[word] : word;
  const holds = (text) => {
    if (text === "${Silent}") return silent;
    if (text === "${isUpdated}") return updated;
    const [left, sign, right] = text.split(" ");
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
    if (name === "FindWindowEx") vars.$4 = after(windows());
    if (name === "GetWindowThreadProcessId") vars.$5 = ["hidden", "app"].includes(vars.$4) ? 7 : 1;
    if (name === "IsWindowVisible") vars.$5 = vars.$4 === "app" ? 1 : 0;
    if (name === "GetForegroundWindow") vars.$5 = "setup";
    if (name === "WaitForSingleObject") vars.$5 = ++look >= endsAt ? 0 : 258;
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
    else if (line.startsWith("System::Call '")) system(line.slice(14, -1));
    else if (line === 'FindWindow $4 "Chrome_WidgetWin_1" "" "" $4') vars.$4 = after(windows().filter((name) => !name.startsWith("tray")));
    else if (line === "HideWindow") calls.push("HideWindow");
    else if (line === "!insertmacro quitSuccess") return [...calls, "quit"];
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

test("setup goes by itself when the app ends without a window or never starts", () => {
  assert.deepEqual(run({ endsAt: 3 }).slice(-3), ["CloseHandle", "HideWindow", "quit"]);
  const never = run({ starts: false });
  assert.deepEqual(never.slice(-2), ["HideWindow", "quit"]);
  assert.ok(!never.includes("WaitForSingleObject"));
});

test("a person's first install moves the unpacked files, every other one copies them with electron-builder's own steps", () => {
  assert.match(macro("customCheckAppRunning"), /!include "\$\{BUILD_RESOURCES_DIR\}\\extract-by-move\.nsh"/);
  const read = (file) => readFileSync(file, "utf8").replace(/\r\n/g, "\n");
  const own = read(new URL("../build/extract-by-move.nsh", import.meta.url));
  const fromBuilder = createRequire(createRequire(import.meta.url).resolve("electron-builder/package.json"));
  const template = read(path.join(path.dirname(fromBuilder.resolve("app-builder-lib/package.json")), "templates/nsis/include/extractAppPackage.nsh"));
  const [, step] = own.match(/( {2}# winkMove\n[\s\S]*? {2}# winkMoveEnd\n\n)/);
  assert.ok(template.includes(own.slice(own.indexOf("!macro extractUsing7za")).replace(step, () => "").trimEnd()), "electron-builder changed extractUsing7za: take its new text into build/extract-by-move.nsh");
  assert.match(step, /\$\{ifNot\} \$\{Silent\}\n\s*\$\{andIfNot\} \$\{isUpdated\}[\s\S]*IsUserAnAdmin[\s\S]*\$\{if\} \$R2 == 0[\s\S]*Rename /);
  assert.match(step, /IfFileExists "\$PLUGINSDIR\\7z-out\\\*\.\*" 0 DoneExtract7za/);
});

test("an update, a silent and an elevated setup keep the default finish", () => {
  assert.deepEqual(run({ updated: true }), []);
  assert.deepEqual(run({ silent: true }), []);
  assert.deepEqual(run({ silent: true, updated: true }), []);
  assert.deepEqual(run({ admin: true }), ["IsUserAnAdmin"]);
});
