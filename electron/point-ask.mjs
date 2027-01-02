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

export function installPointAsk(win, ipc, screen, trusted, createCard, start = startHelper, platform = process.platform) {
  if (platform !== "win32") return;
  const page = win.webContents;
  let target;
  let parked;
  let prepared;
  let active;
  let restored;
  let returning = 0;
  const outbox = new Map();
  const failures = [];

  function advance() {
    if (returning || !target) return;
    if (!active && !prepared && !restored && failures.length) {
      restored = failures.shift();
      restored.reopen();
    }
    for (const pick of outbox.values()) if (!pick.posting) return pick.flush();
  }

  function configure({ accent, untitled } = target.labels) {
    parked.stdin.write(JSON.stringify({ accent, untitled }) + "\n");
  }

  // The press came to nothing.
  function drop() {
    prepared?.close();
    active?.cover(false);
    restored?.cover(false);
    advance();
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
      if (pick) pick.close();
      else escaped = true;
    });
    readHelper(child, (row, images) => {
      if (row.type === "down" && parked === child) {
        // The new helper takes its picture as soon as the last box and its mark are out of it.
        active?.cover(true);
        restored?.cover(true);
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
        // A busy app can read Esc before it reads the release.
        if (escaped) pick.close();
      } else pick?.receive(row, images);
    }, failed);
    configure();
  }

  function prepare(child) {
    const device = currentPointDevice();
    const labels = device ? { ...target.labels, botId: undefined, groupId: undefined, ...device.labels } : target.labels;
    if (device) configure(labels);
    const { botId, groupId, threadId, untitled } = labels;
    const session = crypto.randomUUID();
    const pick = { session, device, close, cover, receive, failed, reply, flush, release, discard, reopen, placed: () => Boolean(location) };
    let card;
    let location;
    let shown = false;
    let picture;
    let draft;
    let sending;
    let posted;
    let captureFailed = false;

    function release() {
      sending = undefined;
      pick.posting = false;
      device?.requests.delete(session);
    }

    function discard() {
      release();
      if (!child.stdin.destroyed) child.stdin.end();
      picture = null;
    }

    const visible = () => active === pick || restored === pick;

    function dismiss(submitted) {
      if (restored === pick) restored = null;
      else {
        active = null;
        if (!location) restored?.cover(false);
      }
      returning++;
      const box = card;
      card = null;
      function finish() {
        child.off("close", finish);
        child.stderr.off("data", returned);
        box?.destroy(submitted);
        returning--;
        advance();
      }
      function returned(bytes) {
        if (bytes.includes(1)) finish();
      }
      if (shown && !child.stdin.destroyed && !child.stderr.destroyed) {
        // The picture can still be streaming, so the focus acknowledgement has its own pipe.
        child.once("close", finish);
        child.stderr.on("data", returned);
        if (submitted) child.stdin.write('{"type":"return"}\n');
        else child.stdin.end('{"type":"restore"}\n');
      } else {
        if (!submitted && !child.stdin.destroyed) child.stdin.end('{"type":"clear"}\n');
        finish();
      }
      shown = false;
    }

    function close() {
      if (prepared === pick) {
        prepared = null;
        card?.destroy();
      } else if (visible()) {
        dismiss(false);
      }
    }

    function cover(on) {
      card.cover(on);
      if (!child.stdin.destroyed) child.stdin.write(`{"type":"${on ? "cover" : "uncover"}"}\n`);
    }

    function unavailable() {
      if (prepared === pick) return close();
      if (!visible()) return;
      close();
      if (target && trusted(target.event)) page.send("point:ask", { type: "failed" });
    }

    function failed() {
      if (picture || captureFailed) return;
      if (!location) return unavailable();
      captureFailed = true;
      if (visible()) card.post({ type: "captureError" });
      else advance();
    }

    function settle(error) {
      if (!outbox.delete(session)) return;
      if (error) {
        release();
        failures.push(pick);
      } else discard();
      advance();
    }

    function reply(update) {
      if (!sending || update?.sendId !== sending) return;
      if (update.type === "posting") {
        posted ??= { sendId: sending, text: update.text };
        pick.posting = true;
        advance();
      } else if (update.type === "accepted") settle(false);
      else if (update.type === "sendError" || update.type === "stopped") {
        if (update.type === "stopped") posted = undefined;
        settle(true);
      }
    }

    // Start posts in Enter order. Their receipts can arrive in any order.
    function flush() {
      if (sending) return;
      if (captureFailed) return settle(true);
      if (!picture) return;
      if (!trusted(target.event) || (device && !device.valid())) return settle(true);
      sending = crypto.randomUUID();
      const request = {
        type: "send", session, threadId, ...(groupId ? { groupId } : { botId }),
        sendId: sending, question: draft.trim(), posted, ...picture,
      };
      if (!device) return page.send("point:ask", request);
      device.requests.set(session, { reply, lost: () => settle(true) });
      device.send(request);
    }

    function receive(row, images) {
      if (active !== pick && draft === undefined) return;
      if (row.type === "spot" && !location) {
        location = row;
        restored?.cover(false);
        card.spot(row);
      } else if (images && location) {
        picture = { images, spot: { title: row.title || untitled, text: row.text || row.name || "" } };
        advance();
      } else failed();
    }

    function open() {
      const box = createCard({
        page, labels, returned: restored === pick,
        close() { if (card === box) close(); },
        failed() { if (card === box) unavailable(); },
        front(handle) {
          if (!visible() || card !== box || !location || child.stdin.destroyed) return;
          const id = handle.length === 8 ? handle.readBigUInt64LE() : handle.readUInt32LE();
          shown = true;
          child.stdin.write(JSON.stringify({ type: "front", window: String(id) }) + "\n");
        },
        submit(text = "") {
          if (!visible() || card !== box || !location) return;
          if (captureFailed || !target) return card.post({ type: captureFailed ? "captureError" : "sendError", draft: text });
          if (draft?.trim() !== text.trim()) posted = undefined;
          draft = text;
          outbox.set(session, pick);
          dismiss(true);
        },
      });
      card = box;
    }

    function reopen() {
      try {
        open();
        card.post({ type: captureFailed ? "captureError" : "sendError", draft });
        card.spot(location);
      } catch {
        unavailable();
      }
    }

    prepared = pick;
    try { open(); }
    catch { unavailable(); }
  }

  function choose(event, labels) {
    if (!trusted(event)) return;
    if (!labels) return detach();
    if (Boolean(labels.botId) === Boolean(labels.groupId)) return;
    const fields = [labels.groupId ? "groupId" : "botId", "threadId", "name", "title", "untitled", "accent", "face"];
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- The target crosses the preload boundary.
    if (!fields.every(field => typeof labels[field] === "string")) return;
    const first = !target;
    target = { event, labels };
    if (first) {
      park();
      advance();
    } else if (parked) configure();
  }

  function pointAt(event, point) {
    if (!trusted(event) || !target || target.labels.groupId || point?.threadId !== target.labels.threadId) return;
    const bounds = win.getContentBounds();
    const zoom = page.getZoomFactor();
    const x = Math.round(point.x * zoom), y = Math.round(point.y * zoom);
    if (!(x >= 0 && x < bounds.width && y >= 0 && y < bounds.height)) return;
    if (!parked || parked.stdin.destroyed) return page.send("point:ask", { type: "failed" });
    const pixel = screen.dipToScreenPoint({ x: bounds.x + x, y: bounds.y + y });
    parked.stdin.write("at " + pixel.x + " " + pixel.y + "\n");
  }

  function reply(event, session, update) {
    const pick = outbox.get(session);
    if (pick && !pick.device && trusted(event)) pick.reply(update);
  }

  function detach() {
    target = null;
    parked?.stdin.end();
    parked = null;
    prepared?.close();
    restored?.cover(false);
    if (active?.placed()) active.cover(false);
    else active?.close();
    // The chat page can reload while the independent question window is still in use.
    for (const [session, pick] of outbox) {
      if (pick.device) continue;
      outbox.delete(session);
      pick.release();
      failures.push(pick);
    }
  }

  ipc.on("point:at", pointAt);
  ipc.on("point:target", choose);
  ipc.on("point:reply", reply);
  win.on("focus", focusLocalPoint);
  win.on("focus", park);
  page.on("did-start-navigation", ({ isMainFrame, isSameDocument }) => {
    if (isMainFrame && !isSameDocument) detach();
  });
  page.on("render-process-gone", detach);
  win.once("closed", () => {
    win.off("focus", focusLocalPoint);
    win.off("focus", park);
    ipc.off("point:at", pointAt);
    ipc.off("point:target", choose);
    ipc.off("point:reply", reply);
    detach();
    active?.close();
    restored?.close();
    for (const pick of [...outbox.values(), ...failures.splice(0)]) pick.discard();
    outbox.clear();
  });
}
