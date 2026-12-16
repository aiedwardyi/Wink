import { execFileSync, spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

const shortcut = "Alt+`";
const helper = "point-ask.exe";

export function buildPointAsk(dir) {
  const framework = join(process.env.SystemRoot, "Microsoft.NET/Framework64/v4.0.30319");
  const file = join(dir, helper);
  mkdirSync(dir, { recursive: true });
  execFileSync(join(framework, "csc.exe"), [
    "/nologo", "/target:winexe", "/optimize+", "/out:" + file, "/lib:" + join(framework, "WPF"),
    "/r:System.Web.Extensions.dll,WindowsBase.dll,UIAutomationClient.dll,UIAutomationTypes.dll",
    join(import.meta.dirname, "resources/point-ask.cs"),
  ], { windowsHide: true });
  return file;
}

let developmentHelper;
function openPicker() {
  const file = process.defaultApp
    ? developmentHelper ??= buildPointAsk(join(import.meta.dirname, "../dist-native"))
    : join(process.resourcesPath, helper);
  return spawn(file, [], { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
}

function message(bytes) {
  const end = bytes.indexOf(10);
  if (end < 0 || bytes.readUInt32BE(end + 1) !== 0x89504e47) throw new Error("Missing window picture");
  const { question, title, text } = JSON.parse(bytes.toString("utf8", 0, end));
  // Captions and UI text can themselves contain attachment tags.
  const quote = value => JSON.stringify(value).replaceAll("<", "\\u003c");
  const context = ["Window " + quote(title), text && "Text at the marked spot " + quote(text)];
  return { text: question + "\n\n" + context.filter(Boolean).join("\n"), image: bytes.subarray(end + 1) };
}

export function installPointAsk(win, ipc, shortcuts, trusted, start = openPicker) {
  let picker;
  let registered = false;
  let activate;
  const page = win.webContents;

  function register() {
    // Windows returns false while another app owns the key. Retry on focus.
    if (activate && !registered) registered = shortcuts.register(shortcut, activate);
  }

  function reset() {
    activate = null;
    const child = picker;
    picker = null;
    child?.kill();
    if (registered) shortcuts.unregister(shortcut);
    registered = false;
  }

  function target(event, key, labels) {
    if (!trusted(event)) return;
    reset();
    if (!key || !labels) return;
    const fields = ["name", "title", "placeholder", "untitled", "capturing", "captureError"];
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- The picker strings cross the preload boundary.
    if (!fields.every(field => typeof labels[field] === "string")) return;
    const reply = result => {
      if (trusted(event)) page.send("point:send", key, result);
    };
    activate = () => {
      if (picker || !trusted(event)) return;
      try {
        const child = picker = start();
        const chunks = [];
        child.stdout.on("data", chunk => chunks.push(chunk));
        child.on("error", () => {
          if (picker !== child) return;
          picker = null;
          reply(null);
        });
        child.on("close", code => {
          if (picker !== child) return;
          picker = null;
          if (code !== 0) return reply(null);
          if (!chunks.length) return;
          try {
            reply(message(Buffer.concat(chunks)));
          } catch {
            reply(null);
          }
        });
        child.stdin.on("error", () => child.kill());
        child.stdin.write(JSON.stringify(labels) + "\n");
      } catch {
        reply(null);
      }
    };
    register();
  }

  ipc.on("point:target", target);
  win.on("focus", register);
  page.on("did-start-navigation", ({ isMainFrame, isSameDocument }) => {
    if (isMainFrame && !isSameDocument) reset();
  });
  page.on("render-process-gone", reset);
  win.once("closed", () => {
    win.off("focus", register);
    ipc.off("point:target", target);
    reset();
  });
}
