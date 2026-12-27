import { execFileSync, spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { currentPointDevice, focusLocalPoint } from "./point-device.mjs";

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

  function configure({ accent, untitled } = target.labels) {
    parked.stdin.write(JSON.stringify({ accent, untitled }) + "\n");
  }

  // The press came to nothing.
  function drop() {
    prepared?.close();
    active?.cover(false);
  }

  function park(replace = true) {
    if (!target || parked || !trusted(target.event)) return;
    let child;
    try {
      child = start();
    } catch {
      return;
    }
    parked = child;
    let pick;
    let escaped = false;
    function failed() {
      if (parked === child) {
        drop();
        parked = null;
        child.stdin.end();
        // A helper that cannot run at all would otherwise be started without end.
        if (replace) park(false);
      } else pick?.failed();
    }
    child.stdin.on("error", () => child.kill());
    child.on("error", failed);
    child.on("close", failed);
    child.stderr.on("data", bytes => {
      if (!bytes.includes(27)) return;
      if (pick) active?.close();
      else escaped = true;
    });
    readHelper(child, (row, images) => {
      if (row.type === "down" && parked === child) {
        // The new helper takes its picture as soon as the last box and its mark are out of it.
        active?.cover(true);
        if (!prepared && target && trusted(target.event)) prepare(child);
      } else if (row.type === "cancel" && parked === child) {
        drop();
        if (row.retire) {
          parked = null;
          child.stdin.end();
          park();
        }
      } else if (row.type === "click" && parked === child) {
        parked = null;
        if (!target || !trusted(target.event)) {
          drop();
          return child.stdin.end();
        }
        park();
        if (!prepared) {
          drop();
          child.stdin.end();
          return page.send("point:ask", { type: "failed" });
        }
        active?.close();
        pick = active = prepared;
        prepared = null;
        pick.activate();
        // A busy app can read Esc before it reads the release.
        if (escaped) pick.close();
      } else pick?.receive(row, images);
    }, failed);
    configure();
  }

  function prepare(child) {
    const { event } = target;
    const device = currentPointDevice();
    const owner = device?.win ?? win;
    const chat = owner.webContents;
    const labels = device ? { ...target.labels, ...device.labels } : target.labels;
    if (device) configure(labels);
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
      if (!trusted(event)) return;
      if (!device || request.type === "failed") return page.send("point:ask", request);
      if (request.type === "send" && !device.valid()) return page.send("point:ask", { type: "failed" });
      if (request.type === "send" || request.type === "close") device.send(request);
    };

    function close(restore = true) {
      if (prepared?.session === session) {
        prepared = null;
        card?.destroy();
        return;
      }
      if (!current()) return;
      active = null;
      if (device?.session === session) {
        device.session = device.reply = device.lost = undefined;
      }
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
        if (question) child.stdin.write('{"type":"return"}\n');
        else child.stdin.end('{"type":"restore"}\n');
      } else {
        if (!question && !child.stdin.destroyed) child.stdin.end('{"type":"clear"}\n');
        card?.destroy();
      }
      if (throttled && !chat.isDestroyed?.()) chat.setBackgroundThrottling(true);
      if (sending || accepted) send({ type: "close", session });
    }

    function cover(on) {
      card.cover(on);
      if (!child.stdin.destroyed) child.stdin.write(`{"type":"${on ? "cover" : "uncover"}"}\n`);
    }

    function unavailable() {
      if (prepared?.session === session) return close();
      if (!current()) return;
      close();
      send({ type: "failed" });
    }

    function failed() {
      if (!current()) {
        if (question) {
          question = null;
          child.stdin.end();
          send({ type: "failed" });
        }
        return;
      }
      if (!placed) return unavailable();
      if (!captureFailed && !picture && !accepted) {
        captureFailed = true;
        question = null;
        card.post({ type: "captureError" });
      }
    }

    function flush() {
      if (!question || sending || (!accepted && !picture)) return;
      sending = crypto.randomUUID();
      send({
        type: "send", ...address, sendId: sending, question: question.text, detached: !current(),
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
      if (!current() && !question) return;
      if (row.type === "spot" && !placed) {
        placed = true;
        throttled = chat.getBackgroundThrottling();
        if (throttled) chat.setBackgroundThrottling(false);
        card.spot(row);
      } else if (images && placed) {
        if (current() && row.icon) card.post({ type: "icon", icon: row.icon });
        picture = { images, spot: { title: row.title || untitled, text: row.text || row.name || "" } };
        flush();
        if (!current()) child.stdin.end();
      } else failed();
    }

    prepared = {
      session, child, close, cover, reply, receive, failed, device,
      activate() {
        if (!device) return;
        if (!device.valid()) return unavailable();
        device.session = session;
        device.reply = update => { if (current() && (sending || accepted)) reply(update); };
        device.lost = () => {
          if (sending) send({ type: "failed" });
          close(false);
        };
      },
    };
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
          if (owner.isMinimized()) owner.restore();
          owner.show();
          owner.focus();
        },
        submit(text) {
          const words = text?.trim() ?? "";
          if (!current() || !placed || question || sending || captureFailed || (accepted && !words)) return;
          question = { text: words };
          if (!child.stdin.destroyed) child.stdin.write('{"type":"fade"}\n');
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
    if (active && !active.device && session === active.session && trusted(event)) active.reply(update);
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
  win.on("focus", focusLocalPoint);
  win.on("focus", park);
  page.on("did-start-navigation", ({ isMainFrame, isSameDocument }) => {
    if (isMainFrame && !isSameDocument) reset();
  });
  page.on("render-process-gone", reset);
  win.once("closed", () => {
    win.off("focus", focusLocalPoint);
    win.off("focus", park);
    ipc.off("point:target", choose);
    ipc.off("point:reply", reply);
    reset();
  });
}
