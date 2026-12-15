// Adapted from T3 Code v0.1.16, apps/server/src/process/SpawnWorker.ts.
/*
MIT License

Copyright (c) 2026 T3 Tools Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/
import { AsyncResource } from "node:async_hooks";
import { subscribe } from "node:diagnostics_channel";
import { basename, join, resolve } from "node:path";
import { Readable, Writable } from "node:stream";
import { Worker } from "node:worker_threads";

const MAX_WORKERS = 4;
const MAX_IDLE_WORKERS = 1;
const workers = new Set();
let nextId = 0;

// Concurrent CreateProcess calls can inherit each other's pipes and prevent EOF.
const windowsSpawnLock = new Int32Array(new SharedArrayBuffer(4));

const workerSource = `
const { parentPort, threadId, workerData } = require("node:worker_threads");
const { spawn } = require("node:child_process");
const { lock } = workerData;
const locked = (launch) => {
  if (lock === undefined) return launch();
  // Wait on the owner compareExchange saw: an unlock after it changes the value, so no wakeup is lost.
  for (let owner; (owner = Atomics.compareExchange(lock, 0, 0, threadId)) !== 0; ) Atomics.wait(lock, 0, owner);
  try {
    return launch();
  } finally {
    Atomics.store(lock, 0, 0);
    Atomics.notify(lock, 0, 1);
  }
};
const children = new Map();
const post = (message, transfer) => parentPort.postMessage(message, transfer);
const serialize = (error) => {
  const out = { message: String(error && error.message) };
  for (const key of ["code", "errno", "syscall", "path", "spawnargs"]) {
    if (error && error[key] !== undefined) out[key] = error[key];
  }
  return out;
};
parentPort.on("message", (request) => {
  const { id } = request;
  if (request.type === "spawn") {
    let child;
    try {
      const start = (command, args, env) => locked(() =>
        spawn(command, args, { ...request.options, env, windowsHide: true }));
      const { fallback } = request;
      if (fallback) {
        try {
          child = start(request.command, request.args, request.options.env);
          if (!child.pid) {
            child.once("error", () => {});
            child = undefined;
          }
        } catch {}
        child ??= start(fallback.command, fallback.args, fallback.env);
      } else child = start(request.command, request.args, request.options.env);
    } catch (error) {
      post({ type: "error", id, error: serialize(error) });
      return;
    }
    children.set(id, child);
    if (child.connected) {
      child.on("message", value => post({ type: "message", id, value }));
      child.on("disconnect", () => post({ type: "disconnect", id }));
    }
    child.on("spawn", () => post({ type: "spawn", id, pid: child.pid, file: child.spawnfile, args: child.spawnargs }));
    child.on("error", (error) => post({ type: "error", id, error: serialize(error) }));
    child.on("exit", (code, signal) => post({ type: "exit", id, code, signal }));
    // Output can still arrive after exit; close follows the last of it.
    child.on("close", () => {
      children.delete(id);
      post({ type: "close", id });
    });
    child.stdio?.forEach((stream, fd) => {
      if (!stream) return;
      stream.on("error", (error) => post({ type: "stream-error", id, fd, error: serialize(error) }));
      if (fd === 0) return;
      // Cloning a Buffer copies its whole backing store; copy the bytes once and transfer them.
      stream.on("data", (chunk) => {
        const data = new Uint8Array(chunk);
        post({ type: "data", id, fd, data }, [data.buffer]);
      });
      stream.on("end", () => post({ type: "eof", id, fd }));
    });
    return;
  }
  const child = children.get(id);
  if (child === undefined) {
    if (request.type === "write") post({ type: "written", id, fd: request.fd, error: { message: "write after exit", code: "EPIPE" } });
    if (request.type === "end") post({ type: "finished", id, fd: request.fd });
    return;
  }
  const stream = child.stdio?.[request.fd];
  switch (request.type) {
    case "message":
      child.send(request.value);
      return;
    case "disconnect":
      if (child.connected) child.disconnect();
      return;
    case "write":
      if (!stream || stream.destroyed) {
        post({ type: "written", id, fd: request.fd, error: { message: "write after end", code: "EPIPE" } });
        return;
      }
      try {
        stream.write(request.data, (error) => post({ type: "written", id, fd: request.fd, error: error ? serialize(error) : undefined }));
      } catch (error) {
        post({ type: "written", id, fd: request.fd, error: serialize(error) });
      }
      return;
    case "end":
      if (!stream || stream.destroyed || stream.writableFinished) post({ type: "finished", id, fd: request.fd });
      else stream.end(() => post({ type: "finished", id, fd: request.fd }));
      return;
    case "flow":
      if (request.paused) stream?.pause();
      else stream?.resume();
      return;
    case "destroy":
      stream?.destroy();
      return;
    case "kill":
      try {
        child.kill(request.signal);
      } catch {}
      return;
  }
});
`;


const toError = error => Object.assign(new Error(error.message), error);

class WorkerChild {
  referenced = true;
  launching = true;
  closed = false;
  paused = new Set();

  constructor(worker, child, stdio) {
    this.worker = worker;
    this.id = ++nextId;
    this.child = child;
    this.receive = AsyncResource.bind(this.onMessage.bind(this));
    child.stdio = stdio.map((mode, fd) => mode === "pipe" || mode === "overlapped" ? this.relay(fd) : null);
    [child.stdin, child.stdout, child.stderr] = child.stdio;
    child.kill = (signal = "SIGTERM") => {
      if (this.closed || child.exitCode !== null || child.signalCode !== null) return false;
      child.killed = true;
      this.post("kill", { signal });
      return true;
    };
    child.ref = () => { this.referenced = true; worker.syncRef(); };
    child.unref = () => { this.referenced = false; worker.syncRef(); };
    if (stdio.includes("ipc")) {
      child.connected = true;
      child.disconnect = () => this.post("disconnect");
      child.send = value => {
        if (!child.connected) return false;
        this.post("message", { value });
        return true;
      };
    }
  }

  post(type, fields, transfer) {
    if (!this.closed) this.worker.thread.postMessage({ type, id: this.id, ...fields }, transfer);
  }

  relay(fd) {
    const destroy = (error, done) => {
      this.post("destroy", { fd });
      done(error);
    };
    if (fd === 0) return new Writable({
      destroy,
      write: (chunk, _, done) => {
        const data = new Uint8Array(chunk);
        this.written = done;
        this.post("write", { fd, data }, [data.buffer]);
      },
      final: done => {
        this.finished = done;
        this.post("end", { fd });
      },
    });
    return new Readable({
      destroy,
      read: () => {
        if (this.paused.delete(fd)) this.post("flow", { fd, paused: false });
      },
    });
  }

  onMessage(message) {
    const { child, worker } = this;
    const { type, fd, data, error, code, signal } = message;
    const pipe = child.stdio[fd];
    switch (type) {
      case "message":
        child.emit("message", message.value);
        break;
      case "disconnect":
        child.connected = false;
        child.emit("disconnect");
        break;
      case "spawn":
        this.launching = false;
        child.pid = message.pid;
        child.spawnfile = message.file;
        child.spawnargs = message.args;
        worker.syncRef();
        child.emit("spawn");
        break;
      case "error":
        child.emit("error", toError(error));
        if (this.launching) this.close();
        break;
      case "data":
        if (!pipe.destroyed && !pipe.push(Buffer.from(data.buffer, data.byteOffset, data.byteLength)) && !this.paused.has(fd)) {
          this.paused.add(fd);
          this.post("flow", { fd, paused: true });
        }
        break;
      case "eof":
        pipe.push(null);
        break;
      case "finished":
        this.finished?.();
        this.finished = undefined;
        break;
      case "written": {
        const done = this.written;
        this.written = undefined;
        done?.(error && toError(error));
        break;
      }
      case "stream-error":
        pipe.destroy(toError(error));
        break;
      case "exit":
        child.exitCode = code;
        child.signalCode = signal;
        child.stdin?.destroy();
        child.emit("exit", code, signal);
        for (const output of [child.stdout, child.stderr]) {
          if (output && output.readableFlowing === null) output.resume();
        }
        break;
      case "close":
        this.close();
        break;
    }
  }

  close() {
    this.closed = true;
    const { child } = this;
    this.worker.release(this);
    child.stdin?.destroy();
    this.written?.(Object.assign(new Error("write after exit"), { code: "EPIPE" }));
    this.finished?.();
    for (const output of [child.stdout, child.stderr]) {
      if (output && !output.readableEnded) output.push(null);
    }
    child.emit("close", child.exitCode, child.signalCode);
  }
}

class SpawnWorker {
  children = new Map();
  thread = new Worker(workerSource, { eval: true, execArgv: [], workerData: {
    lock: process.platform === "win32" ? windowsSpawnLock : undefined,
  } });
  threadId = this.thread.threadId;

  constructor() {
    workers.add(this);
    this.thread.on("message", message => this.children.get(message.id)?.receive(message));
    this.thread.on("error", error => this.fail(error));
    this.thread.on("exit", () => {
      Atomics.compareExchange(windowsSpawnLock, 0, this.threadId, 0);
      Atomics.notify(windowsSpawnLock, 0);
      this.fail(new Error("The process launcher thread exited."));
    });
  }

  get launching() {
    let count = 0;
    for (const child of this.children.values()) if (child.launching) count++;
    return count;
  }

  spawn(child, options, stdio) {
    const job = new WorkerChild(this, child, stdio);
    this.children.set(job.id, job);
    this.syncRef();
    try {
      const args = options.args.slice(1);
      const test = args.indexOf("--test");
      if (process.platform === "win32" && !options.winkRunner && /^node(?:\.exe)?$/i.test(basename(options.file)) &&
          test >= 0 && args.slice(0, test).every(arg => arg.startsWith("-"))) {
        const root = process.env.OMB_RESOURCES_PATH ?? (import.meta.dirname.includes("app.asar") ? process.resourcesPath : resolve(import.meta.dirname, ".."));
        args.unshift(join(root, "scripts/hidden-runner.mjs"), "--require=" + join(root, "scripts/node-test-windows.cjs"));
      }
      job.post("spawn", {
        command: options.file, args, fallback: options.winkFallback,
        options: {
          stdio, cwd: options.cwd, env: { ...(options.env ?? process.env) },
          argv0: options.argv0, detached: options.detached, windowsVerbatimArguments: options.windowsVerbatimArguments,
          uid: options.uid, gid: options.gid, serialization: options.serialization,
        },
      });
    } catch (error) {
      this.release(job);
      throw error;
    }
  }

  syncRef() {
    if ([...this.children.values()].some(job => job.launching || job.referenced)) this.thread.ref();
    else this.thread.unref();
  }

  release(job) {
    this.children.delete(job.id);
    this.syncRef();
    if (this.children.size || [...workers].filter(worker => !worker.children.size).length <= MAX_IDLE_WORKERS) return;
    workers.delete(this);
    void this.thread.terminate();
  }

  fail(error) {
    if (!workers.delete(this)) return;
    for (const job of this.children.values()) {
      if (job.launching) job.receive({ type: "error", error });
      else {
        if (job.child.exitCode === null && job.child.signalCode === null) {
          try { process.kill(job.child.pid, "SIGKILL"); } catch {}
          job.receive({ type: "exit", code: null, signal: "SIGKILL" });
        }
        job.receive({ type: "close" });
      }
    }
  }
}

function availableWorker() {
  let best;
  for (const worker of workers) {
    if (!worker.launching) return worker;
    if (!best || worker.launching < best.launching) best = worker;
  }
  return workers.size < MAX_WORKERS ? new SpawnWorker() : best;
}

// Node's execFile and the chat host capture spawn before startup. Intercept each new
// ChildProcess after argument validation, keeping Node's timeouts, aborts and output limits.
subscribe("child_process", ({ process: child }) => {
  const spawn = child.spawn;
  child.spawn = function (options) {
    const io = options.stdio ?? "pipe";
    const stdio = typeof io === "string" ? [io, io, io] : [...io];
    while (stdio.length < 3) stdio.push("pipe");
    // Live stream handles cannot be cloned across threads.
    if (stdio.some(mode => mode && typeof mode === "object")) {
      return spawn.call(this, { ...options, windowsHide: true });
    }
    this._handle.close();
    this._handle = null;
    this.spawnfile = options.file;
    this.spawnargs = options.args;
    this.winkLaunch = true;
    availableWorker().spawn(this, options, stdio);
    return 0;
  };
});
