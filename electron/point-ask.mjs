import { execFileSync, spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

const helper = "point-ask.exe";

export function buildPointAsk(dir) {
  const framework = join(process.env.SystemRoot, "Microsoft.NET/Framework64/v4.0.30319");
  const file = join(dir, helper);
  mkdirSync(dir, { recursive: true });
  execFileSync(join(framework, "csc.exe"), [
    "/nologo", "/target:winexe", "/optimize+", "/out:" + file, "/lib:" + join(framework, "WPF"),
    "/r:System.Web.Extensions.dll,WindowsBase.dll,UIAutomationClient.dll,UIAutomationTypes.dll",
    ...["ask", "area", "picture"].map(part => join(import.meta.dirname, `resources/point-${part}.cs`)),
  ], { windowsHide: true });
  return file;
}

let developmentHelper;
function startHelper() {
  const file = process.defaultApp
    ? developmentHelper ??= buildPointAsk(join(import.meta.dirname, "../dist-native"))
    : join(process.resourcesPath, helper);
  return spawn(file, [String(process.pid)], { windowsHide: true });
}

function readHelper(child, receive, failed) {
  let line = Buffer.alloc(0);
  let header;
  let image;
  const images = [];
  let offset = 0;
  function fail() {
    child.stdout.off("data", read);
    failed();
  }

  function read(chunk) {
    while (chunk.length) {
      if (header) {
        const copied = chunk.copy(image, offset);
        offset += copied;
        chunk = chunk.subarray(copied);
        if (offset === image.length) {
          if (image.readBigUInt64BE() !== 0x89504e470d0a1a0an) return fail();
          images.push(image);
          if (images.length === header.bytes.length) {
            child.stdout.off("data", read);
            return receive(header, images);
          }
          offset = 0;
          image = Buffer.alloc(header.bytes[images.length]);
        }
        continue;
      }
      const end = chunk.indexOf(10);
      line = Buffer.concat([line, end < 0 ? chunk : chunk.subarray(0, end)]);
      if (line.length > 1024 * 1024) return fail();
      if (end < 0) return;
      chunk = chunk.subarray(end + 1);
      try {
        const row = JSON.parse(line.toString("utf8"));
        line = Buffer.alloc(0);
        if (row.type === "ready") continue;
        if (["down", "cancel", "click", "spot"].includes(row.type)) receive(row);
        else if (row.type === "picture" && Array.isArray(row.bytes) && row.bytes.length && row.bytes.length <= 64 &&
          row.bytes.every(size => Number.isSafeInteger(size) && size >= 8 && size <= 10 * 1024 * 1024)) {
          header = row;
          image = Buffer.alloc(row.bytes[0]);
        } else return fail();
      } catch {
        return fail();
      }
    }
  }
  child.stdout.on("data", read);
}

export function installPointAsk(win, ipc, _shortcuts, trusted, createCard, start = startHelper, platform = process.platform) {
  if (platform !== "win32") return;
  const page = win.webContents;
  let target;
  let parked;
  let prepared;
  let active;

  function configure() {
    const { accent, untitled } = target.labels;
    parked.stdin.write(JSON.stringify({ accent, untitled }) + "\n");
  }

  function park() {
    if (!target || parked || !trusted(target.event)) return;
    let child;
    try {
      child = start();
    } catch {
      return;
    }
    parked = child;
    function failed() {
      if (parked === child) {
        prepared?.close();
        parked = null;
        child.stdin.end();
      } else if (active?.child === child) active.failed();
    }
    child.stdin.on("error", () => child.kill());
    child.on("error", failed);
    child.on("close", failed);
    readHelper(child, (row, images) => {
      if (row.type === "down" && parked === child) {
        if (!prepared && target && trusted(target.event)) prepare(child);
      } else if (row.type === "cancel" && parked === child) {
        prepared?.close();
        if (row.retire) {
          parked = null;
          child.stdin.end();
          park();
        }
      } else if (row.type === "click" && parked === child) {
        parked = null;
        if (!target || !trusted(target.event)) {
          prepared?.close();
          return child.stdin.end();
        }
        park();
        if (!prepared) {
          child.stdin.end();
          return page.send("point:ask", { type: "failed" });
        }
        active?.close();
        active = prepared;
        prepared = null;
      } else if (active?.child === child) active.receive(row, images);
    }, failed);
    configure();
  }

  function prepare(child) {
    const { event, labels } = target;
    const { botId, threadId, untitled } = labels;
    const session = crypto.randomUUID();
    const address = { session, botId, threadId };
    let card;
    let placed = false;
    let shown = false;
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

    function close(restore = true) {
      if (prepared?.session === session) {
        prepared = null;
        card?.destroy();
        return;
      }
      if (!current()) return;
      active = null;
      picture = null;
      if (restore && shown && !child.stdin.destroyed && !child.stderr.destroyed) {
        // The picture can still be streaming, so the focus acknowledgement has its own pipe.
        const finish = () => {
          child.off("close", finish);
          child.stderr.off("data", finish);
          card.destroy();
        };
        child.once("close", finish);
        child.stderr.once("data", finish);
        child.stdin.end('{"type":"restore"}\n');
      } else {
        if (!child.stdin.destroyed) child.stdin.end('{"type":"clear"}\n');
        card?.destroy();
      }
      if (throttled && !page.isDestroyed?.()) page.setBackgroundThrottling(true);
      if (sending || accepted) send({ type: "close", session });
    }

    function unavailable() {
      if (prepared?.session === session) return close();
      if (!current()) return;
      close();
      send({ type: "failed" });
    }

    function failed() {
      if (!current()) return;
      if (!placed) return unavailable();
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
        spot: picture?.spot,
        images: picture?.images,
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

    function receive(row, images) {
      if (row.type === "spot" && !placed) {
        placed = true;
        throttled = page.getBackgroundThrottling();
        if (throttled) page.setBackgroundThrottling(false);
        card.spot(row);
      } else if (images && placed) {
        if (row.icon) card.post({ type: "icon", icon: row.icon });
        picture = { images, spot: { title: row.title || untitled, text: row.text || row.name || "" } };
        flush();
      } else failed();
    }

    prepared = { session, child, close, reply, receive, failed };
    try {
      card = createCard({
        page, labels, close, failed: unavailable,
        front(handle) {
          if (!current() || !placed || child.stdin.destroyed) return;
          const id = handle.length === 8 ? handle.readBigUInt64LE() : handle.readUInt32LE();
          shown = true;
          child.stdin.write(JSON.stringify({ type: "front", window: String(id) }) + "\n");
        },
        open() {
          if (!current()) return;
          send({ type: "open", ...address });
          close(false);
          if (win.isMinimized()) win.restore();
          win.show();
          win.focus();
        },
        submit(text) {
          if (!current() || !placed || question || sending || captureFailed || !text?.trim()) return;
          question = text.trim();
          flush();
        },
      });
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
    const first = !target;
    target = { event, labels };
    if (first) park();
    else if (parked) configure();
  }

  function reply(event, session, update) {
    if (active && session === active.session && trusted(event)) active.reply(update);
  }

  function reset() {
    target = null;
    prepared?.close();
    active?.close();
    parked?.stdin.end();
    parked = null;
  }

  ipc.on("point:target", choose);
  ipc.on("point:reply", reply);
  win.on("focus", park);
  page.on("did-start-navigation", ({ isMainFrame, isSameDocument }) => {
    if (isMainFrame && !isSameDocument) reset();
  });
  page.on("render-process-gone", reset);
  win.once("closed", () => {
    win.off("focus", park);
    ipc.off("point:target", choose);
    ipc.off("point:reply", reply);
    reset();
  });
}
