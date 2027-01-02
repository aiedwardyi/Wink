import { randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnTerminalPty } from "./terminal-pty.mjs";
import { endedPanes, holdWorkerHostLock, workerHostRecord, writeWorkerHostRecord } from "./worker-host-identity.mjs";
import { WORKER_HOST_PROTOCOL, keepRing, sameProof, textChunks, workerHostPeer, workerHostProof } from "./worker-host-protocol.mjs";

const RING_BYTES = 256 * 1024;
const MAX_PANES = 64;
const MAX_UNAUTHENTICATED = 4;
const AUTH_MS = 5_000;
const KILL_MS = 5_000;
const LOG_BYTES = 1024 * 1024;
const ENDED_MS = 30 * 24 * 60 * 60_000;
const PANE_ID = /^[\w-]{1,64}$/;
const MARK = /\x1b\]133;([CD])((?:;[^\x07\x1b]{0,200})?)(?:\x07|\x1b\\)/g;

const slot = process.argv[2];
const file = (name) => path.join(slot, name);
const log = (error) => {
  try {
    if (fs.statSync(file("host-errors.log"), { throwIfNoEntry: false })?.size > LOG_BYTES) fs.truncateSync(file("host-errors.log"));
    fs.appendFileSync(file("host-errors.log"), `${new Date().toISOString()} ${error?.stack ?? error}\n`);
  } catch {}
};
const refuse = (reason) => {
  log(reason);
  process.exit(1);
};
process.on("uncaughtException", log);
process.on("unhandledRejection", log);

const config = workerHostRecord(file("launch.json"));
if (!config?.nonce || !config.secret || !config.pipe || !config.ptyModule) refuse("Missing worker host launch record");
const self = fileURLToPath(import.meta.url);
const within = (target, folder) => {
  const relative = path.relative(folder, target);
  return !relative.startsWith("..") && !path.isAbsolute(relative);
};
// An update replaces the app folder while this host is still running.
if (config.install && [process.execPath, self, config.ptyModule].some((target) => within(target, config.install))) refuse("Worker host runtime is inside the app folder");
try { holdWorkerHostLock(file("host.lock")); } catch { refuse("Another worker host holds this slot"); }
// An open file keeps this layer from being renamed away while panes still start from it.
fs.openSync(self, "r");

// One file per pane whose job is over. An older host replaces panes.json with its own panes, but never touches these.
const ending = (id) => path.join(file("ended"), id);
const finish = (id, exit, turn, flag = "w") => {
  try { fs.writeFileSync(ending(id), JSON.stringify({ exit, turn }), { flag, mode: 0o600, flush: true }); } catch (error) {
    if (error.code !== "EEXIST") log(error);
    return false;
  }
  return true;
};
const unfinish = (id) => {
  try { fs.rmSync(ending(id), { force: true }); } catch (error) {
    log(error);
    // The pane's own line, with its higher turn, now tells that this end is old.
    persist();
  }
};
try { fs.mkdirSync(file("ended"), { recursive: true }); } catch (error) { log(error); }
let ids = [];
try { ids = fs.readdirSync(file("ended")); } catch (error) { log(error); }
// The first save below replaces what the last host left, which may be one that kept its ends only there.
const kept = endedPanes(slot, ids);
// Raised whenever a pane starts and whenever it starts again after an end.
let turns = 0;
for (const [id, { exit, turn }] of kept) if (exit !== "unknown" && PANE_ID.test(String(id))) {
  turns = Math.max(turns, turn);
  finish(id, exit, turn, "wx");
}
for (const id of ids) {
  turns = Math.max(turns, workerHostRecord(ending(id))?.turn ?? 0);
  // An app that lost its run never asks for the end again.
  try { if (!kept.has(id) || fs.statSync(ending(id)).mtimeMs < Date.now() - ENDED_MS) fs.rmSync(ending(id), { force: true }); } catch (error) { log(error); }
}
// Without its line, an old end that cannot be read now would later pass for a new one.
const unsure = [...kept.values()].flatMap(({ exit, line }) => exit === "unknown" && line ? [line] : []);

const panes = new Map();
let controller = null;
let epoch = 0;
let unauthenticated = 0;
let greeted = false;
let exitTimer = null;
let stopTail = Promise.resolve();

const describe = (pane) => ({ id: pane.id, pid: pane.pid, start: pane.start, ready: pane.ready, cols: pane.cols, rows: pane.rows, seq: pane.seq, bytes: pane.bytes, exit: pane.exit, mark: pane.mark, input: pane.input, output: pane.output, tag: pane.tag });
let unsaved = false;
const persist = () => {
  try {
    writeWorkerHostRecord(file("panes.json"), { host: process.pid, nonce: config.nonce, panes: [...unsure.filter(({ id }) => !panes.has(id)), ...[...panes.values()].map(({ id, pid, start, ready, exit, over, turn, filed, tag }) => ({ id, pid, start, ready, exit: exit ?? (over ? 0 : null), open: exit === null, turn, filed, tag }))] });
    unsaved = false;
  } catch (error) {
    if (!unsaved) log(error);
    unsaved = true;
  }
};
const notify = (name, value) => {
  try { controller?.peer.emit(name, value); } catch {}
};
const settle = () => {
  clearTimeout(exitTimer);
  exitTimer = null;
  if (controller) return;
  const live = [...panes.values()].filter((pane) => !pane.gone);
  // An app in the middle of its hello must not find the host gone.
  if (!live.length) exitTimer = setTimeout(() => unauthenticated ? settle() : process.exit(0), greeted ? 500 : 30_000);
  // A shell that ignores its kill must not hold up a host nobody can reach.
  else if (live.every((pane) => pane.doomed)) exitTimer = setTimeout(() => process.exit(0), 10_000);
};
const find = (id) => {
  const pane = panes.get(id);
  if (!pane || pane.doomed) throw new Error("Unknown pane");
  return pane;
};
const send = (pane, seq, bytes) => {
  try { controller.peer.data(pane.id, seq, bytes); } catch {}
};
// A command that ends leaves its shell open, so the shell's exit alone would miss the end of the job.
const follow = (pane, kind, value) => {
  if (pane.doomed) return;
  const over = kind === "D" && (pane.working || pane.over);
  pane.working = kind === "C";
  if (over === pane.over) return;
  pane.over = over;
  if (over) pane.filed = finish(pane.id, null, pane.turn);
  else {
    pane.turn = ++turns;
    unfinish(pane.id);
  }
  persist();
};
const record = (pane, text) => {
  pane.output = Date.now();
  if (unsaved) persist();
  const source = pane.carry + text;
  let last = null;
  for (const match of source.matchAll(MARK)) {
    if (!match[2].startsWith(`;${pane.id};`)) continue;
    last = match;
    follow(pane, match[1], match[2]);
  }
  if (last) pane.mark = { kind: last[1], value: last[2].slice(1), at: pane.output };
  const open = source.lastIndexOf("\x1b]");
  pane.carry = open >= (last ? last.index + last[0].length : 0) && source.length - open <= 256 ? source.slice(open) : source.endsWith("\x1b") ? "\x1b" : "";
  for (const chunk of textChunks(text)) {
    const bytes = Buffer.from(chunk);
    keepRing(pane, bytes, RING_BYTES);
    if (pane.attached) send(pane, pane.seq, bytes);
  }
};
// conpty.node edits one unlocked process-wide pty list on every shell exit, so panes stop one at a time.
const stop = (pane) => {
  stopTail = stopTail.then(async () => {
    // ConPTY aborts the whole process when a pane is killed while it is still starting.
    await pane.pty.ready.catch(() => {});
    if (pane.exit === null) await Promise.race([pane.pty.kill(), new Promise((resolve) => setTimeout(resolve, KILL_MS))]);
  }).catch(() => {});
  return stopTail;
};
const clear = () => {
  for (const pane of panes.values()) {
    if (pane.gone) panes.delete(pane.id);
    else if (!pane.doomed) {
      pane.doomed = true;
      void stop(pane);
    }
  }
  persist();
};
const release = (connection) => {
  if (controller !== connection) return;
  controller = null;
  for (const pane of panes.values()) pane.attached = false;
  // Only a controller that can adopt panes later may leave them running.
  if (!connection.adopt) clear();
  if (unsaved) persist();
  settle();
};
const admit = (connection, capabilities) => {
  const previous = controller;
  controller = connection;
  connection.adopt = Array.isArray(capabilities) && capabilities.includes("adopt");
  greeted = true;
  epoch++;
  for (const pane of panes.values()) pane.attached = false;
  if (previous) {
    try { previous.peer.emit("fenced", { epoch }); } catch {}
    setTimeout(() => previous.peer.close(), 1_000);
  }
  if (!connection.adopt) clear();
  settle();
  return { epoch, host: process.pid, capabilities: ["adopt"], panes: [...panes.values()].filter((pane) => !pane.doomed).map(describe) };
};

const commands = {
  list: () => [...panes.values()].filter((pane) => !pane.doomed).map(describe),
  spawn({ id, shell, args, cwd, env, cols, rows, tag = null }) {
    if (!PANE_ID.test(String(id)) || panes.has(id)) throw new Error("Invalid pane id");
    if ([...panes.values()].filter((pane) => !pane.gone).length >= MAX_PANES) throw new Error("Worker host is full");
    const pane = { id, tag: tag === null ? null : String(tag).slice(0, 256), pid: null, start: Date.now(), ready: null, cols, rows, seq: 0, ring: [], head: 0, bytes: 0, exit: null, error: null, gone: false, doomed: false, working: false, over: false, turn: ++turns, filed: false, mark: null, carry: "", input: 0, output: 0, attached: true, attaching: 0 };
    pane.pty = spawnTerminalPty(config.ptyModule, shell, args, { name: "xterm-256color", cols, rows, cwd, env, useConptyDll: process.platform === "win32" });
    panes.set(id, pane);
    // A pane that starts over keeps its id.
    unfinish(id);
    settle();
    pane.pty.onData((text) => record(pane, text));
    pane.pty.onError((error) => { pane.error = error.message; });
    pane.pty.onExit(({ exitCode }) => {
      pane.exit = exitCode;
      // A pane this host stops for an app that cannot adopt was cut off, and one that never started has done nothing.
      pane.filed = pane.ready === null || pane.doomed || finish(id, exitCode, pane.turn);
      persist();
      // An attach that has not sent the ring yet tells the end after it.
      if (!pane.doomed && !pane.attaching) notify("exit", { id, exitCode, error: pane.error });
    });
    void pane.pty.exited.then(() => {
      pane.gone = true;
      // A pane that never started has nothing to replay.
      if (pane.ready === null || pane.doomed) {
        panes.delete(id);
        persist();
      }
      if (!pane.doomed && !pane.attaching) notify("gone", { id });
      settle();
    });
    // The reply does not wait for ConPTY, so a slow shell start never looks like a silent host.
    void pane.pty.ready.then(() => {
      pane.pid = pane.pty.pid;
      pane.ready = Date.now();
      persist();
      if (!pane.doomed) notify("ready", { id, pid: pane.pid });
    }, () => {});
    return true;
  },
  attach({ id, fromSeq = 0 }, connection) {
    const pane = find(id);
    const first = pane.ring[pane.head]?.seq ?? pane.seq + 1;
    pane.attached = false;
    pane.attaching++;
    // The reply goes out first, then the ring, then live output, all in order.
    setImmediate(() => {
      pane.attaching--;
      if (controller !== connection || pane.doomed) return;
      for (let index = pane.head; index < pane.ring.length; index++) {
        if (pane.ring[index].seq > fromSeq) send(pane, pane.ring[index].seq, pane.ring[index].bytes);
      }
      pane.attached = true;
      if (pane.exit !== null) notify("exit", { id, exitCode: pane.exit, error: pane.error });
      if (pane.gone) notify("gone", { id });
    });
    const sizes = pane.ring.slice(pane.head).filter(({ cols, rows }, n, all) => cols !== all[n - 1]?.cols || rows !== all[n - 1].rows).map(({ seq, cols, rows }) => ({ seq, cols, rows }));
    return { pid: pane.pid, seq: pane.seq, sizes, first, truncated: fromSeq + 1 < first, exit: pane.exit, cols: pane.cols, rows: pane.rows };
  },
  async resize({ id, cols, rows }) {
    const pane = find(id);
    await pane.pty.resize(cols, rows);
    Object.assign(pane, { cols, rows });
    return true;
  },
  async kill({ id, force = false }) {
    const pane = find(id);
    if (force) await pane.pty.terminate();
    else await stop(pane);
    return true;
  },
  forget({ id }) {
    if (!find(id).gone) throw new Error("Pane is still running");
    panes.delete(id);
    unfinish(id);
    persist();
    return true;
  },
  detach(_input, connection) {
    release(connection);
    setTimeout(() => connection.peer.close(), 1_000);
    return true;
  },
};

const server = net.createServer((socket) => {
  if (unauthenticated >= MAX_UNAUTHENTICATED) {
    socket.destroy();
    return;
  }
  unauthenticated++;
  const connection = { peer: null, adopt: false, authenticated: false, nonce: null, challenge: null };
  const deadline = setTimeout(() => socket.destroy(), AUTH_MS);
  // A failed handshake gets no reply at all, not even an error.
  const reject = () => {
    socket.destroy();
    throw new Error("Worker host unavailable");
  };
  connection.peer = workerHostPeer(socket, {
    request(method, [input]) {
      if (connection.authenticated) {
        if (controller !== connection) throw new Error("fenced");
        if (!Object.hasOwn(commands, method)) throw new Error("Unsupported worker host request");
        if (unsaved) persist();
        return commands[method](input ?? {}, connection);
      }
      if (method === "hello" && !connection.nonce && input?.protocol === WORKER_HOST_PROTOCOL && /^[\w-]{16,64}$/.test(String(input.nonce))) {
        connection.nonce = String(input.nonce);
        connection.challenge = randomUUID();
        return { nonce: connection.challenge, proof: workerHostProof(config.secret, "host", connection.nonce, connection.challenge) };
      }
      if (method !== "auth" || !connection.nonce || !sameProof(input?.proof, workerHostProof(config.secret, "client", connection.nonce, connection.challenge))) return reject();
      connection.authenticated = true;
      unauthenticated--;
      clearTimeout(deadline);
      return admit(connection, input.capabilities);
    },
    write(id, text) {
      if (!connection.authenticated) return reject();
      if (controller !== connection) throw new Error("fenced");
      const pane = find(id);
      pane.input = Date.now();
      return pane.pty.write(text);
    },
  });
  socket.on("close", () => {
    clearTimeout(deadline);
    if (!connection.authenticated) unauthenticated--;
    release(connection);
  });
});
server.on("error", refuse);
server.listen(config.pipe, () => {
  writeWorkerHostRecord(file("host.json"), { protocol: WORKER_HOST_PROTOCOL, pid: process.pid, nonce: config.nonce, secret: config.secret, pipe: config.pipe });
  try { fs.unlinkSync(file("launch.json")); } catch {}
  settle();
});
