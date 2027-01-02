import { execFile } from "node:child_process";
import { scrubbedEnv } from "./config.ts";

// Starting git blocks the server loop (CreateProcess on Windows, 7-50 ms each), so only a few start at once.
const RUNNING = 2;

interface Read { args: string[]; limit: number; settle(error: Error | null, stdout: Buffer): void }

const waiting = new Map<string, { read: Read; done: Promise<Buffer> }>();
let running = 0;

// A read identical to one still waiting shares its run: that run starts after both asked, so neither sees older files.
export function gitRead(args: string[], limit: number): Promise<Buffer> {
  const key = JSON.stringify([limit, args]);
  const queued = waiting.get(key);
  if (queued) return queued.done;
  let settle!: Read["settle"];
  const done = new Promise<Buffer>((resolve, reject) => {
    settle = (error, stdout) => error ? reject(Object.assign(error, { stdout: stdout.toString("utf8") })) : resolve(stdout);
  });
  waiting.set(key, { read: { args, limit, settle }, done });
  next();
  return done;
}

function next() {
  for (const [key, { read }] of waiting) {
    if (running >= RUNNING) return;
    waiting.delete(key);
    running++;
    try {
      execFile("git", read.args, {
        windowsHide: true, timeout: 5_000, maxBuffer: read.limit, encoding: "buffer",
        env: scrubbedEnv({ ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_PAGER: "cat" }),
      }, (error, stdout) => { running--; read.settle(error, stdout); next(); });
    } catch (error) {
      running--;
      read.settle(error as Error, Buffer.alloc(0));
    }
  }
}
