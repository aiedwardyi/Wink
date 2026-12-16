import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setInterval } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";
import { chatFolder } from "../server/t3/record-file.ts";

const exe = path.resolve(process.argv[2] ?? "release/win-unpacked/Orbit.exe");
const started = Date.now();
const elapsed = () => ((Date.now() - started) / 1000).toFixed(1) + "s";
// GitHub's temporary folder has a short name (RUNNER~1). Claude reports the full one.
const base = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "wink-chat-"));
const root = path.join(base, "wink-lv0-host", "window");
const data = path.join(root, "data");
const bin = path.join(root, "bin");
function bot(name, folder, engine, instanceId, model) {
  const id = name.toLowerCase();
  return {
    id, name, threadId: "thread-" + id, color: "blue", notifications: false, autoApprove: true,
    title: "", description: "", unread: false, createdAt: Date.now(), resumeCursors: {},
    cwd: path.join(root, folder), engine, modelSelection: { instanceId, model, mode: "pinned" },
  };
}
const desk = bot("Desk", "sample", "codex", "codex", "gpt-6.2-sol");
const studio = bot("Studio", "한글 폴더", "grok", "grok", "grok-4.7");
const garden = bot("Garden", "garden", "gemini", "antigravity", "sample");
const library = bot("Library", "library", "claude", "claude", "claude-sonnet-5-5");
const workshop = bot("Workshop", "workshop", "muse", "muse", "muse-ember-1.1");
const bots = [desk, studio, garden, library, workshop];
const env = {
  SystemRoot: process.env.SystemRoot, windir: process.env.windir, ComSpec: process.env.ComSpec,
  PATH: path.join(process.env.SystemRoot, "System32"), PATHEXT: ".EXE;.CMD;.BAT",
  HOME: path.join(root, "home"), USERPROFILE: path.join(root, "home"),
  APPDATA: path.join(root, "appData"), LOCALAPPDATA: path.join(root, "appData"),
  TEMP: base, TMP: base, OMB_VERIFY_PROBE_ROOT: root, OMB_USER_DATA: path.join(root, "userData"), OMB_DATA_DIR: data,
};

function seed() {
  for (const dir of [path.join(env.HOME, "Downloads"), env.APPDATA, env.OMB_USER_DATA, data, bin, ...bots.map(b => b.cwd)]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(path.join(data, "bots.json"), JSON.stringify(bots.map(({ engine, ...bot }) => bot)));
  // Grok's chat opens only with a saved sign-in. The other engines here answer for themselves.
  fs.mkdirSync(path.join(env.HOME, ".grok"));
  fs.writeFileSync(path.join(env.HOME, ".grok", "auth.json"), JSON.stringify({ sample: { key: "sample" } }));
  execFileSync(path.join(env.SystemRoot, "Microsoft.NET/Framework64/v4.0.30319/csc.exe"), [
    "/nologo", "/out:" + path.join(bin, "agy.exe"),
    path.resolve(import.meta.dirname, "../server/testing/window-engine.cs"),
  ], { windowsHide: true, env });
  for (const name of ["agy", "codex", "grok", "claude", "muse"]) {
    if (name !== "agy") fs.copyFileSync(path.join(bin, "agy.exe"), path.join(bin, name + ".exe"));
    fs.copyFileSync(path.resolve(import.meta.dirname, "../server/testing/window-engine.mjs"), path.join(bin, name + ".mjs"));
    fs.writeFileSync(path.join(bin, name + ".txt"), process.execPath);
  }
}

async function connect(url) {
  const socket = new WebSocket(url);
  await once(socket, "open");
  let seq = 0;
  const pending = new Map();
  let failure;
  socket.onmessage = ({ data }) => {
    const { id, result, error, method, params } = JSON.parse(data);
    if (method === "Network.responseReceived" && params.type === "Document" &&
        params.response.url.includes("/api/t3/screen/") && params.response.status >= 400) {
      failure = new Error("the chat page returned HTTP " + params.response.status);
    }
    const item = pending.get(id);
    if (!item) return;
    pending.delete(id);
    if (error) item.reject(new Error(error.message));
    else item.resolve(result);
  };
  function send(method, params = {}) {
    return new Promise((resolve, reject) => {
      pending.set(++seq, { resolve, reject });
      socket.send(JSON.stringify({ id: seq, method, params }));
    });
  }
  async function evaluate(fn, ...args) {
    if (failure) throw failure;
    const expression = "(" + fn + ")(..." + JSON.stringify(args) + ")";
    const { result, exceptionDetails } = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  }
  socket.onclose = () => {
    for (const call of pending.values()) call.reject(new Error("the chat window disconnected"));
    pending.clear();
  };
  return { send, evaluate, close: () => socket.close() };
}

const turns = [];
function checkEngine() {
  const saved = JSON.parse(fs.readFileSync(path.join(data, "bots.json"), "utf8"));
  for (const bot of bots) {
    const choice = saved.find(b => b.id === bot.id)?.modelSelection;
    if (choice?.instanceId !== bot.modelSelection.instanceId || choice.model !== bot.modelSelection.model) {
      throw new Error(bot.name + " changed its saved engine or model to " + choice?.instanceId + " / " + choice?.model);
    }
  }
  const log = path.join(bin, "turns.log");
  const receipts = fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n") : [];
  for (const [i, receipt] of receipts.entries()) {
    const { engine, cwd, question } = JSON.parse(receipt);
    const turn = turns[i];
    if (!turn || question !== turn.question) throw new Error("the engine received an unexpected message");
    if (engine !== turn.bot.engine) throw new Error(engine + " answered " + turn.bot.name + " instead of " + turn.bot.engine);
    if (turn.bot.cwd !== cwd) throw new Error(turn.bot.name + " answered in the wrong folder");
  }
  return receipts.length === turns.length;
}

function savedMessages(bot) {
  const file = path.join(chatFolder(data, bot.threadId), "chat.sqlite");
  if (!fs.existsSync(file)) return [];
  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    return db.prepare("SELECT body FROM messages ORDER BY rowid").all().map(row => JSON.parse(row.body))
      .filter(row => row.kind === "text").map(row => [row.role, row.text]);
  } catch (error) {
    // Poll again while the server holds the file (SQLITE_BUSY or SQLITE_LOCKED).
    if (error.code === "ERR_SQLITE_ERROR" && [5, 6].includes(error.errcode)) return null;
    throw error;
  } finally { db?.close(); }
}

function checkServer() {
  if (!checkEngine()) return false;
  for (const bot of bots) {
    const expected = turns.filter(t => t.bot === bot).flatMap(t => [["user", t.question], ["bot", t.answer]]);
    const rows = savedMessages(bot);
    if (rows === null || rows.length < expected.length) return false;
    if (JSON.stringify(rows) !== JSON.stringify(expected)) throw new Error(bot.name + " saved the wrong messages");
  }
  return true;
}

async function until(read, reason) {
  const deadline = Date.now() + 35000;
  for await (const _ of setInterval(16)) {
    const result = await read();
    if (result) return result;
    if (Date.now() > deadline) throw new Error(reason);
  }
}

async function open({ send, evaluate }, bot) {
  const point = await until(() => evaluate(id => {
    const row = document.querySelector('[data-sidebar-row-id="' + id + '"] [role=button]');
    if (!row?.getClientRects().length) return;
    const r = row.getBoundingClientRect();
    const x = r.x + r.width / 2, y = r.y + r.height / 2;
    if (row.contains(document.elementFromPoint(x, y))) return { x, y };
  }, bot.id), bot.name + " was missing from the list");
  for (const type of ["mousePressed", "mouseReleased"]) {
    await send("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 });
  }
  await until(() => evaluate(id => {
    const frame = document.querySelector('iframe[data-t3-screen="' + id + '"]:not([inert])');
    const box = frame?.contentDocument?.querySelector('[data-testid="composer-editor"]');
    if (!frame?.checkVisibility({ visibilityProperty: true }) || !box?.isContentEditable || !box.getClientRects().length) return false;
    // Start typing at first paint even if the cursor went elsewhere.
    return new Promise(resolve => requestAnimationFrame(() => resolve(true)));
  }, bot.id), bot.name + " did not show a message box");
}

async function ask({ send, evaluate }, bot) {
  const number = turns.length + 1;
  const question = "question" + number;
  for (const key of question) {
    await send("Input.dispatchKeyEvent", { type: "keyDown", key, text: key });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key });
  }
  const typed = await evaluate((id, text) => {
    const frames = document.querySelectorAll("iframe[data-t3-screen]");
    return Array.from(frames).every(frame => {
      const box = frame.contentDocument?.querySelector('[data-testid="composer-editor"]');
      return frame.dataset.t3Screen === id ? !frame.inert && box?.textContent === text : !box?.textContent.includes(text);
    });
  }, bot.id, question);
  if (!typed) throw new Error("typing missed the message box in " + bot.name);
  await until(() => evaluate(id => {
    const frame = document.querySelector('iframe[data-t3-screen="' + id + '"]:not([inert])');
    return !!frame?.contentDocument?.querySelector("button[type=submit]:enabled");
  }, bot.id), bot.name + " never enabled Send");
  turns.push({ bot, question, answer: bot.engine + " answer" + number });
  for (const type of ["rawKeyDown", "char", "keyUp"]) {
    await send("Input.dispatchKeyEvent", { type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13, ...(type === "char" && { text: "\r" }) });
  }
}

async function exercise(client, restart) {
  const { send, evaluate } = client;
  await send("Network.enable");
  // Give the hidden page keyboard events without moving the desktop cursor.
  await send("Emulation.setFocusEmulationEnabled", { enabled: true });
  await evaluate(() => {
    localStorage.setItem("omb-onboarding-done", "1");
    localStorage.setItem("omb-skin", "astra-light");
  });
  await send("Page.reload");
  for (const bot of restart ? bots : [desk, studio, desk, garden, library, workshop]) {
    console.log(elapsed(), restart ? "Reopening" : "Opening", bot.name, bot.engine);
    await open(client, bot);
    if (!restart) await ask(client, bot);
    await until(async () => {
      if (!checkEngine()) return false;
      return evaluate((id, turns) => {
        const frames = [...document.querySelectorAll("iframe[data-t3-screen]")];
        const active = frames.find(f => f.dataset.t3Screen === id && !f.inert);
        if (!active?.checkVisibility({ visibilityProperty: true })) return false;
        for (const turn of turns) {
          for (const [role, text] of [["user", turn.question], ["assistant", turn.answer]]) {
            for (const frame of frames) {
              const rows = frame.contentDocument?.querySelectorAll('[data-message-role="' + role + '"]') ?? [];
              const matches = Array.from(rows).filter(row => row.innerText.includes(text));
              if (frame.dataset.t3Screen !== turn.bot.id && matches.length) throw new Error("a message appeared in another chat");
              if (frame === active && turn.bot.id === id && !matches.some(row => row.getClientRects().length)) return false;
            }
          }
        }
        return true;
      }, bot.id, turns);
    }, bot.name + (restart ? " lost messages after restart" : " did not show the message and reply after one Enter"));
    await until(checkServer, "the server did not save the conversation in " + bot.name);
    console.log(elapsed(), bot.name, restart ? "restored" : "answered", bot.engine);
  }
}

// The app's own output is out of sight here. Show what was on screen and in its log before the folder goes.
async function explain(client) {
  const frames = await client?.evaluate(() => ({
    window: document.body?.innerText.replace(/\s+/g, " ").slice(0, 600),
    chats: Array.from(document.querySelectorAll("iframe[data-t3-screen]"), frame => {
      const page = frame.contentDocument;
      return { bot: frame.dataset.t3Screen, hidden: frame.inert, address: page?.location.pathname.slice(0, 60),
        state: page?.readyState, text: page?.body?.innerText.replace(/\s+/g, " ").slice(0, 300),
        waiting: page?.defaultView?.performance.getEntriesByType("resource").length };
    }),
  })).catch(error => error.message);
  console.error("What the window showed: " + JSON.stringify(frames ?? "no window", null, 1));
  for (const entry of fs.readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || entry.name !== "server.log") continue;
    const lines = fs.readFileSync(path.join(entry.parentPath, entry.name), "utf8").trim().split("\n");
    console.error("The end of its log:\n" + lines.slice(-80).join("\n"));
  }
}

// Windows keeps the file locked while the window is still writing it.
function windowPort(file) {
  try {
    return Number(fs.readFileSync(file, "utf8").split("\n")[0]);
  } catch (error) {
    if (["ENOENT", "EBUSY"].includes(error.code)) return 0;
    throw error;
  }
}

async function launch(restart) {
  const file = path.join(root, "sessionData", "DevToolsActivePort");
  if (fs.existsSync(file)) fs.unlinkSync(file);
  const proc = spawn(exe, ["--user-data-dir=" + env.OMB_USER_DATA, "--mute-audio", "--remote-debugging-port=0"],
    { cwd: root, env, windowsHide: true, stdio: "ignore" });
  const done = once(proc, "exit");
  let client, timer, code;
  async function run() {
    const target = await until(async () => {
      if (proc.exitCode !== null) throw new Error("Wink exited during startup");
      const port = windowPort(file);
      if (!port) return;
      const pages = await (await fetch("http://127.0.0.1:" + port + "/json/list")).json();
      return pages.find(p => p.type === "page" && p.url.startsWith("http://127.0.0.1:"));
    }, "Wink did not open its window");
    client = await connect(target.webSocketDebuggerUrl);
    if (!fs.existsSync(path.join(env.HOME, ".orbit", "bin", "orbit-msg.ps1"))) {
      throw new Error("Wink did not install its helpers in the temporary home");
    }
    await exercise(client, restart);
  }
  try {
    await Promise.race([run(), done.then(() => { throw new Error("Wink closed early"); }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Wink stopped responding")), 95000); })]);
  } catch (error) {
    await Promise.race([explain(client), new Promise(resolve => setTimeout(resolve, 10000))])
      .catch(failed => console.error("The app's state could not be read: " + failed.message));
    throw error;
  } finally {
    clearTimeout(timer);
    const stop = setTimeout(() => proc.kill(), 20000);
    if (client) client.send("Page.close").catch(() => {});
    else proc.kill();
    [code] = await done;
    clearTimeout(stop);
    client?.close();
  }
  if (proc.killed) throw new Error("Wink did not exit within 20 seconds of closing the window");
  if (code !== 0) throw new Error("Wink exited with code " + code + " while closing the window");
  checkEngine();
}

try {
  seed();
  await launch(false);
  await launch(true);
  console.log("Packaged chat passed in " + elapsed());
} catch (error) {
  console.error("::error::Packaged chat failed in " + elapsed() + " because " + error.message.split("\n")[0] + ".");
  process.exitCode = 1;
} finally {
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 });
}
