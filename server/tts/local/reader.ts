import { execFile, fork, type ChildProcess, type ForkOptions } from "node:child_process";
import { availableParallelism, freemem } from "node:os";
import { promisify } from "node:util";
import { ensureVoice } from "./files.ts";
import type { Produce } from "./route.ts";

export const idleLimit = 60_000;
export const hasRoom = (bytes: number) => bytes >= 1800 * 1024 ** 2;

export function macAvailable(stats: string) {
  const size = Number(stats.match(/page size of (\d+) bytes/)?.[1]);
  let pages = 0;
  for (const [,count] of stats.matchAll(/^Pages (?:free|inactive|speculative|purgeable):\s*(\d+)/gm)) pages += Number(count);
  return pages * size;
}
async function memory() {
  if (process.platform !== "darwin") return freemem();
  try {
    const { stdout } = await promisify(execFile)("/usr/bin/vm_stat",[],{ timeout: 2000, windowsHide: true });
    return macAvailable(stdout) || freemem();
  } catch { return freemem(); }
}

async function launch(dataDir: string, threads: number, send: Parameters<Produce>[1], signal: AbortSignal) {
  if (!hasRoom(await memory())) throw Error("memory");
  const root = await ensureVoice(dataDir, progress => send({ progress }), signal)
    .catch(() => { throw Error("download"); });
  if (!hasRoom(await memory())) throw Error("memory");
  signal.throwIfAborted();
  const file = import.meta.url.endsWith(".ts") ? "./worker.ts" : "./tts/local/worker.js";
  // SAFETY: fork hands windowsHide on to spawn; only Node's ForkOptions type leaves it out.
  return fork(new URL(file, import.meta.url), [root, String(threads)], {
    windowsHide: true, serialization: "advanced", stdio: ["ignore","ignore","ignore","ipc"],
    execArgv: [], env: { ELECTRON_RUN_AS_NODE: "1", SystemRoot: process.env.SystemRoot },
  } as ForkOptions);
}

export function reader(dataDir: string, threads = Math.min(4, availableParallelism()), start = launch): Produce {
  let worker: ChildProcess | undefined;
  let idle: NodeJS.Timeout | undefined;
  function stop() {
    clearTimeout(idle);
    worker?.kill();
    worker = undefined;
  }
  const run: Produce = async (parts, send, signal) => {
    signal.throwIfAborted();
    clearTimeout(idle);
    if (!worker?.connected) worker = await start(dataDir, threads, send, signal);
    const child = worker;
    await new Promise<void>((resolve, reject) => {
      const fail = () => finish("worker");
      let held: Buffer[] | undefined = [];
      let release: NodeJS.Timeout | undefined;
      function flush(duration?: number) {
        if (!held || signal.aborted) return;
        send({bytes:Buffer.concat(held), duration});
        held = undefined;
      }
      function receive(update: { total: number; bytes: Buffer; duration?: number; done: boolean; error?: string; stage?: string; bufferMs: number }) {
        clearTimeout(release);
        if (update.error) return finish(update.error === "length" ? "length" : update.stage ?? "worker");
        if (signal.aborted) {
          child.send("stop");
          return finish();
        }
        if (held) {
          if (!held.length) send({ total: update.total });
          held.push(update.bytes);
          if (update.bufferMs && !update.done) release = setTimeout(flush,update.bufferMs);
          else flush(update.duration);
        } else send({bytes:update.bytes,duration:update.duration});
        if (update.done) finish();
        else child.send("next");
      }
      function finish(error?: string) {
        clearTimeout(release);
        child.off("message", receive).off("exit", fail).off("error", fail);
        if (error) {
          stop();
          reject(Error(error));
        } else {
          idle = setTimeout(stop, idleLimit);
          idle.unref();
          resolve();
        }
      }
      child.on("message", receive).once("exit", fail).once("error", fail);
      child.send(parts);
    });
  };
  let pending = Promise.resolve();
  return (parts,send,signal) => {
    const next = pending.then(()=>run(parts,send,signal));
    pending = next.catch(()=>{});
    return next;
  };
}
