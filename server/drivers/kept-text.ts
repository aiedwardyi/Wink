import type { ChildProcess } from "node:child_process";

import { killCliTree } from "../procs.ts";
import { warmPool, type Lease } from "./warm-pool.ts";

/** Text helpers started ahead of their one prompt. The pool closes them on sign-out, update, idle and low memory. */
export function createKeptText<T extends { child: ChildProcess; stop?: () => void }>(engine: string, instanceId: string, incarnation: string) {
  const waiting = new WeakMap<Lease, T>();
  const keyOf = (id: string) => ({ engine, instanceId, threadId: `text:${id}` });
  const captured = (id: string) => ({ generation: warmPool.generation(keyOf(id)), incarnation, identity: "" });
  return {
    /** Rises when the sign-in changes: a helper prepared before that must not be kept. */
    generation: (id: string) => warmPool.generation(keyOf(id)),
    keep(id: string, open: () => T): void {
      const lease = warmPool.reserve(keyOf(id), id, captured(id), "text");
      if (typeof lease === "string" || waiting.has(lease)) return;
      let helper: T;
      try {
        helper = open();
      } catch {
        lease.release("spawn failed");
        return;
      }
      waiting.set(lease, helper);
      const { child } = helper;
      let over = false;
      const exited = new Promise<void>((resolve) => {
        const end = () => { over = true; resolve(); };
        child.once("close", end);
        child.once("error", end);
      });
      lease.attach({
        session: { kind: "fresh" },
        alive: () => !over && child.exitCode === null,
        close: async () => {
          if (!over) helper.stop ? helper.stop() : killCliTree(child);
          await exited;
        },
      });
      lease.ready();
    },
    /** The waiting helper, if one is; `release` ends it after its answer. */
    take(id: string): { helper: T; release: () => void } | undefined {
      const taken = warmPool.take(keyOf(id), id, captured(id), undefined);
      if (typeof taken !== "object") return;
      const lease = "hit" in taken ? taken.hit : taken.pending;
      const helper = waiting.get(lease);
      const release = () => lease.release("answered");
      if (helper) return { helper, release };
      release();
    },
  };
}
