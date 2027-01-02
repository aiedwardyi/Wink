import { MessageChannel, Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import fs from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import path from "node:path";
import { spawnGate, startTerminal } from "./spawn-gate.mjs";

const require = createRequire(import.meta.url);
// Windows commits a thread's whole stack up front, 4 MB by default; these threads only pass text on.
const SMALL_STACK = process.platform === "win32" ? { stackSizeMb: 1 } : undefined;
const FLUSH_MS = 1_000;
let relay = null;

// ConPTY needs its output read off the pane's own thread. node-pty starts a thread per pane for that; here one serves them all.
// It is never the main thread, which may be waiting at the spawn gate for the very start that needs the reader.
function relayPort() {
  if (!relay) {
    const thread = relay = new Worker(new URL(import.meta.url), { workerData: { conoutRelay: true }, resourceLimits: SMALL_STACK });
    const gone = () => { if (relay === thread) relay = null; };
    thread.on("error", gone);
    thread.on("exit", gone);
    thread.unref();
  }
  const { port1, port2 } = new MessageChannel();
  relay.postMessage(port1, [port1]);
  return port2;
}

export function spawnTerminalPty(modulePath, shell, args, options) {
  const conout = process.platform === "win32" ? relayPort() : null;
  // node-pty's socket closes its own file number. A tracked one is closed again when the thread ends, and may be another file's by then.
  const worker = new Worker(new URL(import.meta.url), { workerData: { modulePath, shell, args, options, gate: spawnGate, conout }, transferList: conout ? [conout] : [], resourceLimits: SMALL_STACK, trackUnmanagedFds: false });
  const dataListeners = new Set();
  const exitListeners = new Set();
  const errorListeners = new Set();
  const requests = new Map();
  let nextRequestId = 0;
  let exited = false;
  let ready = false;
  let resolveReady;
  let rejectReady;
  const readyPromise = new Promise((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  let resolveExited;
  const exitedPromise = new Promise((resolve) => {
    resolveExited = resolve;
  });
  const errorValue = (value) => value instanceof Error ? value : new Error(String(value));
  const notifyError = (error) => {
    const cause = errorValue(error);
    for (const listener of errorListeners) {
      try { listener(cause); } catch {}
    }
    return cause;
  };
  const rejectRequests = (error) => {
    const cause = errorValue(error);
    for (const { reject } of requests.values()) reject(cause);
    requests.clear();
  };
  const finish = (exitCode) => {
    if (exited) return;
    exited = true;
    if (!ready) rejectReady(new Error("Terminal worker exited before ready"));
    rejectRequests(new Error("Terminal has exited"));
    for (const listener of exitListeners) listener({ exitCode });
  };
  const fail = (error, fatal = true) => {
    const cause = notifyError(error);
    if (fatal) {
      if (!ready) rejectReady(cause);
      finish(1);
    }
  };
  const request = (type, payload) => {
    if (exited) return Promise.reject(new Error("Terminal has exited"));
    const requestId = ++nextRequestId;
    return new Promise((resolve, reject) => {
      requests.set(requestId, { resolve, reject });
      try {
        worker.postMessage({ type, requestId, ...payload });
      } catch (error) {
        requests.delete(requestId);
        reject(error);
      }
    });
  };
  worker.on("message", (message) => {
    if (message.type === "ready") {
      ready = true;
      handle.pid = message.pid;
      resolveReady();
    }
    if (message.type === "data") for (const listener of dataListeners) listener(message.data);
    if (message.type === "exit") {
      if (Number.isInteger(message.requestId)) {
        const pending = requests.get(message.requestId);
        if (pending) {
          requests.delete(message.requestId);
          pending.resolve();
        }
      }
      finish(message.exitCode);
    }
    if (message.type === "error") {
      const requestId = message.requestId;
      if (Number.isInteger(requestId) && requests.has(requestId)) {
        const pending = requests.get(requestId);
        requests.delete(requestId);
        pending.reject(new Error(message.message || "Terminal operation failed"));
      } else {
        fail(new Error(message.message || "Terminal worker failed"), message.fatal !== false);
      }
    }
    if (message.type === "ack" && Number.isInteger(message.requestId)) {
      const pending = requests.get(message.requestId);
      if (!pending) return;
      requests.delete(message.requestId);
      pending.resolve();
    }
  });
  worker.on("error", (error) => {
    fail(error);
  });
  worker.on("exit", (exitCode) => {
    if (exitCode !== 0 && !exited) fail(new Error(`Terminal worker exited (${exitCode})`));
    finish(exitCode);
    resolveExited();
  });
  const handle = {
    pid: null,
    onData: (listener) => dataListeners.add(listener),
    onExit: (listener) => exitListeners.add(listener),
    onError: (listener) => errorListeners.add(listener),
    ready: readyPromise,
    // The shell's exit arrives before the worker thread is gone.
    exited: exitedPromise,
    write: (data) => request("write", { data }),
    resize: (cols, rows) => request("resize", { cols, rows }),
    kill: () => request("kill", {}),
    terminate: () => worker.terminate(),
  };
  return handle;
}

// Stands in for node-pty's ConoutConnection, which starts the thread this saves.
function shareConout(modulePath, port) {
  const file = path.join(path.dirname(modulePath), "windowsConoutConnection.js");
  if (!fs.existsSync(file)) return;
  require(file).ConoutConnection = class {
    constructor(pipe) {
      this.pipe = pipe;
      port.postMessage(pipe);
    }
    onReady(listener) { port.once("message", listener); }
    connectSocket(socket) { socket.connect(`${this.pipe}-worker`); }
    dispose() {
      clearTimeout(this.closing);
      this.closing = setTimeout(() => port.close(), FLUSH_MS);
    }
  };
}

if (!isMainThread && workerData?.conoutRelay) {
  parentPort.on("message", (port) => port.once("message", (pipe) => {
    const conout = new net.Socket();
    let out = null;
    const server = net.createServer((socket) => {
      server.close();
      out = socket.on("error", end);
      conout.pipe(out);
    });
    // The port closes when the pane's thread ends, however it ends.
    const end = () => {
      server.close();
      conout.destroy();
      out?.destroy();
    };
    port.on("close", end);
    server.on("error", end);
    conout.on("error", end);
    conout.connect(pipe, () => server.listen(`${pipe}-worker`, () => port.postMessage("ready")));
  }));
}

if (!isMainThread && workerData?.modulePath) {
  try {
    if (workerData.conout) shareConout(workerData.modulePath, workerData.conout);
    const killRequests = new Set();
    const pty = startTerminal(workerData.gate, () => require(workerData.modulePath).spawn(workerData.shell, workerData.args, workerData.options));
    pty.onData((data) => parentPort.postMessage({ type: "data", data }));
    pty.onExit(({ exitCode }) => {
      for (const requestId of killRequests) parentPort.postMessage({ type: "ack", requestId });
      parentPort.postMessage({ type: "exit", exitCode });
      // Exit this worker so ConPTY's reader cannot outlive the finished shell.
      process.exit(0);
    });
    parentPort.on("message", (message) => {
      try {
        if (message.type === "write") pty.write(message.data);
        if (message.type === "resize") pty.resize(message.cols, message.rows);
        if (message.type === "kill") {
          if (Number.isInteger(message.requestId)) killRequests.add(message.requestId);
          pty.kill();
        }
        if (message.type !== "kill" && Number.isInteger(message.requestId)) parentPort.postMessage({ type: "ack", requestId: message.requestId });
      } catch (error) {
        parentPort.postMessage({ type: "error", requestId: message.requestId, message: error instanceof Error ? error.message : String(error) });
      }
    });
    parentPort.postMessage({ type: "ready", pid: pty.pid });
  } catch (error) {
    parentPort.postMessage({ type: "error", fatal: true, message: error instanceof Error ? error.message : String(error) });
    process.exit(1);
  }
}
