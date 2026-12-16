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

function readPicker(child, spot, picture, failed) {
  let line = Buffer.alloc(0);
  let header;
  let image;
  let offset = 0;
  let done = false;

  child.stdout.on("data", chunk => {
    while (chunk.length && !done) {
      if (header) {
        offset += chunk.copy(image, offset);
        if (offset === image.length) {
          done = true;
          if (image.readBigUInt64BE() === 0x89504e470d0a1a0an) picture(image, header.text);
          else failed();
        }
        return;
      }
      const end = chunk.indexOf(10);
      line = Buffer.concat([line, end < 0 ? chunk : chunk.subarray(0, end)]);
      if (line.length > 1024 * 1024) {
        done = true;
        return failed();
      }
      if (end < 0) return;
      chunk = chunk.subarray(end + 1);
      try {
        const row = JSON.parse(line.toString("utf8"));
        line = Buffer.alloc(0);
        if (row.type === "ready") continue;
        if (row.type === "spot") spot(row);
        else if (row.type === "picture" && Number.isSafeInteger(row.bytes) && row.bytes >= 8 && row.bytes <= 20 * 1024 * 1024) {
          header = row;
          image = Buffer.alloc(row.bytes);
        } else {
          done = true;
          failed();
        }
      } catch {
        done = true;
        failed();
      }
    }
  });
}

export function installPointAsk(win, ipc, shortcuts, trusted, createCard, start = openPicker) {
  const page = win.webContents;
  let target;
  let registered = false;
  let active;

  function register() {
    if (target && !registered) registered = shortcuts.register(shortcut, activate);
  }

  function activate() {
    if (active || !target || !trusted(target.event)) return;
    const { event, labels } = target;
    const { botId, threadId, name, title, untitled, accent } = labels;
    const session = crypto.randomUUID();
    const address = { session, botId, threadId };
    let child;
    let card;
    let location;
    let picture;
    let question;
    let sending;
    let accepted = false;
    let captureFailed = false;
    let throttled;
    const current = () => active?.session === session;
    const send = request => {
      if (trusted(event)) page.send("point:ask", request);
    };

    function close() {
      if (!current()) return;
      active = null;
      picture = null;
      child?.stdin.end('{"type":"clear"}\n');
      card?.destroy();
      if (throttled && !page.isDestroyed?.()) page.setBackgroundThrottling(true);
      if (sending || accepted) send({ type: "close", session });
    }

    function unavailable() {
      if (!current()) return;
      close();
      send({ type: "failed" });
    }

    function failed() {
      if (!current()) return;
      if (!location) return unavailable();
      if (!captureFailed && !picture && !accepted) {
        captureFailed = true;
        question = null;
        card.post({ type: "captureError" });
      }
    }

    function flush() {
      if (!current() || !question || sending || (!accepted && !picture)) return;
      sending = crypto.randomUUID();
      send({
        type: "send", ...address, sendId: sending, question,
        spot: accepted ? undefined : { title: location.title || untitled, text: picture.text || location.name || "" },
        image: picture?.image,
      });
      question = null;
    }

    function reply(update) {
      if (update.type !== "chat") {
        if (!sending || update.sendId !== sending) return;
        if (update.type === "accepted") {
          accepted = true;
          picture = null;
        }
        sending = null;
      }
      card.post(update);
    }

    active = { session, close, reply };
    try {
      card = createCard({
        page, labels, close, failed: unavailable,
        open() {
          if (!current()) return;
          send({ type: "open", ...address });
          close();
          if (win.isMinimized()) win.restore();
          win.show();
          win.focus();
        },
        submit(text) {
          if (!current() || !location || question || sending || captureFailed || !text?.trim()) return;
          question = text.trim();
          flush();
        },
      });
      child = start();
      child.stdin.on("error", () => child.kill());
      child.on("error", failed);
      child.on("close", code => {
        if (!current()) return;
        child = null;
        if (!location && code === 0) close();
        else failed();
      });
      readPicker(child, row => {
        if (!current() || location) return;
        location = row;
        throttled = page.getBackgroundThrottling();
        if (throttled) page.setBackgroundThrottling(false);
        card.spot(row);
        if (row.icon) card.post({ type: "icon", icon: row.icon });
      }, (image, text) => {
        if (!current()) return;
        picture = { image, text };
        flush();
      }, failed);
      child.stdin.write(JSON.stringify({ name, title, untitled, accent, face: card.face ?? "" }) + "\n");
    } catch {
      unavailable();
    }
  }

  function choose(event, labels) {
    if (!trusted(event)) return;
    if (!labels) return reset();
    const fields = ["botId", "threadId", "name", "title", "untitled", "accent", "face"];
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- The target crosses the preload boundary.
    if (!fields.every(field => typeof labels[field] === "string")) return;
    target = { event, labels };
    register();
  }

  function reply(event, session, update) {
    if (active && session === active.session && trusted(event)) active.reply(update);
  }

  function reset() {
    target = null;
    active?.close();
    if (registered) shortcuts.unregister(shortcut);
    registered = false;
  }

  ipc.on("point:target", choose);
  ipc.on("point:reply", reply);
  win.on("focus", register);
  page.on("did-start-navigation", ({ isMainFrame, isSameDocument }) => {
    if (isMainFrame && !isSameDocument) reset();
  });
  page.on("render-process-gone", reset);
  win.once("closed", () => {
    win.off("focus", register);
    ipc.off("point:target", choose);
    ipc.off("point:reply", reply);
    reset();
  });
}
