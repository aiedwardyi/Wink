import { createHash, randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { z } from "zod";
import { createJobRunner, type JobKey, type JobLaunch, type JobRecord } from "../electron/background-runner.mjs";
import type { createMailboxReceipts } from "./mailbox-receipts.ts";
import type { Message, Store } from "./store.ts";
import { postJob } from "./job-transport.ts";
import { workerCommand } from "./worker-launch.ts";
import { onNativeJob, retireCommands, stoppedCommand, stopParked } from "./native-jobs.ts";
import { redactSecretsInText } from "./redact.ts";

type Scope = { botId: string; threadId: string };
type Turn = Scope & {
  engine: string; cwd?: string; message: Message; grant: string;
  permits(command?: string): boolean;
};
type Access = { url: string; token: string };
type Dependencies = {
  store: Pick<Store, "bot" | "botByThread" | "taskByThread" | "appendMessage" | "row">;
  receipts: ReturnType<typeof createMailboxReceipts>;
  bridge(): Access | null;
  origin(): string;
  wake(scope: Scope): void;
  artifact(job: JobRecord): void;
  folder(botId: string): string;
  fetch?: typeof fetch;
};
const record = z.object({
  id: z.string(), botId: z.string(), threadId: z.string(), cwd: z.string(), label: z.string(), instruction: z.string(),
  digest: z.string(), exit: z.number().nullable(), stopped: z.boolean(), tail: z.string().optional(), truncated: z.boolean().optional(),
  gone: z.boolean().optional(),
});
class LaunchRefused extends Error {}
const reply = z.object({ refused: z.boolean().optional(), error: z.string().optional(), job: record.nullable().optional() });
const request = z.discriminatedUnion("op", [
  z.object({ op: z.literal("terminal_spawn"), background: z.literal(true), label: z.string().trim().min(1).max(40),
    cwd: z.string().max(2048).optional(), command: z.string().trim().min(1).max(8192) }).strict(),
  ...(["terminal_read", "terminal_close"] as const).map(op => z.object({ op: z.literal(op), sessionId: z.string().regex(/^job-[\da-f-]{36}$/) }).strict()),
]);
type State = { job: JobRecord; owner: "pending" | "host" | "local" | "unknown"; ready?: Promise<void>; cancelled?: boolean; command?: string };
const same = (a: Scope, b: Scope) => a.botId === b.botId && a.threadId === b.threadId;
const key = ({ id, botId, threadId }: JobKey) => ({ id, botId, threadId });

export function createBackgroundJobs(deps: Dependencies) {
  const entries = new Map<string, State>();
  const turns = new Map<string, Turn>();
  const stopped = new Map<string, string[]>();
  let shuttingDown = false;
  const local = createJobRunner({ changed(job) {
    if (job.exit !== null && !shuttingDown) {
      void host("jobRelease", key(job)).catch(console.error);
      void receive(job).then(() => local.ack(job)).catch(console.error);
    }
  } });

  async function host(op: string, input: JobLaunch | JobKey): Promise<JobRecord | null> {
    const bridge = deps.bridge();
    if (!bridge) throw new Error("Terminal unavailable");
    const response = await postJob(bridge.url + "/v1/terminal/job", bridge.token, { op, input }, 12_000, undefined, deps.fetch);
    const data = reply.parse(response.data);
    if (op === "jobStart" && data.refused) throw new LaunchRefused(data.error);
    if (!response.ok) throw new Error(data.error || "Job host unavailable");
    if (data.job === undefined) throw new Error("Missing job response");
    return data.job;
  }

  async function note(scope: Scope, id: string, text: string, wake = true) {
    const { threadId, botId } = scope;
    await deps.receipts.accept({ pane: id, bot: botId, teacher: threadId }, id, async receipt => {
      if (!deps.store.taskByThread(botId, threadId)) return { ok: true };
      const row = deps.store.appendMessage(threadId, { role: "bot", kind: "note", text, origin: deps.origin(),
        ...(receipt ? { mailbox: { key: receipt } } : {}) });
      if (wake && deps.store.bot(botId)?.threadId === threadId) deps.wake(scope);
      return { ok: true, id: row.id };
    });
  }
  function lost(threadId: string, command: string, cwd: string) {
    const lines = stopped.get(threadId) ?? [];
    lines.push(stoppedCommand(command, cwd));
    stopped.set(threadId, lines);
  }
  const unsubscribe = onNativeJob(job => {
    const bot = deps.store.botByThread(job.threadId);
    if (!bot) return;
    if (job.result) void note({ botId: bot.id, threadId: job.threadId }, job.id, `Background task ${job.command} in ${job.cwd} reported (untrusted): ${job.result}`).catch(console.error);
    else lost(job.threadId, job.command, job.cwd);
  });

  async function receive(job: JobRecord & { gone?: boolean }) {
    const { botId, threadId, id, exit } = job;
    if (!deps.store.taskByThread(botId, threadId)) return { removed: true };
    let state = entries.get(id);
    if (state && !same(job, state.job)) throw new Error("Invalid job owner");
    if (job.gone && exit === null) {
      await note(job, id, `Lost contact with ${job.label} in ${job.cwd}. Check its status before starting another copy.`, false);
      return {};
    }
    if (!state) {
      state = { job, owner: "host" };
      entries.set(id, state);
    }
    if (state.job.exit !== null && exit === null) return {};
    state.job = job;
    if (exit !== null) {
      const status = job.stopped ? "stopped" : "finished";
      await note(job, id, `Background job ${id} (${job.label}) ${status} with exit code ${exit}.${job.gone ? "" : " Use terminal_read with this sessionId for output."}`, !job.stopped);
      const done = [...entries.values()].filter(entry => entry.job.exit !== null);
      for (const old of done.slice(0, -64)) entries.delete(old.job.id);
    }
    return {};
  }

  async function stop(state: State) {
    state.cancelled = true;
    await state.ready?.catch(() => {});
    if (state.job.exit !== null || state.owner === "pending") return;
    if (state.owner === "local") await local.stop(state.job);
    else if (!await host("jobStop", key(state.job))) throw new Error("Job owner unavailable");
  }

  async function launch(state: State, input: JobLaunch) {
    try {
      let job = await host("jobStart", input);
      // Only a definite refusal may change owners. The pending entry also
      // covers an interrupt before the first response reaches the proxy.
      if (job === null) {
        if (state.cancelled || shuttingDown || !deps.store.taskByThread(input.botId, input.threadId)) {
          entries.delete(input.id);
          throw new Error("Job cancelled");
        }
        state.owner = "local";
        state.command = redactSecretsInText(input.command);
        job = await local.start(input);
        if (!job) throw new Error("Local job capacity reached");
      } else {
        if (job?.id !== input.id || !same(job, input)) throw new Error("Invalid launch acknowledgement");
        state.owner = "host";
      }
      if (state.job.exit === null) state.job = job;
      const launched = job;
      setImmediate(() => deps.artifact(launched));
    } catch (error) {
      if (error instanceof LaunchRefused || state.owner === "local" || !entries.has(input.id)) {
        entries.delete(input.id);
        if (!(error instanceof LaunchRefused)) await host("jobRelease", key(input)).catch(console.error);
      }
      else state.owner = "unknown";
      throw error;
    }
  }

  async function tool(scope: Scope, value: unknown, grant: unknown) {
    const turn = turns.get(scope.threadId);
    const bot = deps.store.bot(scope.botId);
    if (!turn || !grant || grant !== turn.grant || !same(turn, scope) || !bot || bot.shareTerminalWithChat === false || !deps.bridge() ||
      !deps.store.taskByThread(scope.botId, scope.threadId)) throw new Error("Terminal access expired");
    const args = request.parse(value);
    if (!turn.permits(args.op === "terminal_spawn" ? args.command : args.op === "terminal_close" ? "stop job" : undefined)) {
      throw new Error("Background operation not permitted in this turn");
    }
    if (args.op === "terminal_spawn") {
      const { command, label } = args;
      if (workerCommand(command).kind !== "shell") throw new Error("Use a worker pane for engine launches");
      const cwd = args.cwd ?? turn.cwd ?? deps.folder(scope.botId);
      if (!isAbsolute(cwd) || cwd.includes("\0")) throw new Error("An absolute local working folder is required");
      const digest = createHash("sha256").update(JSON.stringify([command, cwd])).digest("hex");
      let count = 0;
      for (const state of entries.values()) {
        const j = state.job;
        if (j.botId === scope.botId && j.exit === null) count++;
        if (!same(j, scope) || j.digest !== digest) continue;
        // An edit forks a sibling row. A genuinely new request has another parent.
        const prior = j.instruction === turn.message.id ? turn.message : deps.store.row(scope.threadId, j.instruction);
        if (j.instruction === turn.message.id || (prior && prior.parentId === turn.message.parentId && prior.text === turn.message.text)) {
          await state.ready?.catch(() => {});
          return `Existing job sessionId ${j.id} (${state.owner === "unknown" ? "launch uncertain" : state.job.exit === null ? "running" : "finished"}). Read before retrying.`;
        }
      }
      if (count >= 128) throw new Error("Bot job capacity reached");
      const id = "job-" + randomUUID();
      const meta = { ...scope, cwd, id, label, digest, instruction: turn.message.id };
      const state: State = { job: { ...meta, exit: null, stopped: false }, owner: "pending" };
      entries.set(id, state);
      state.ready = launch(state, { ...meta, engine: turn.engine, command });
      try { await state.ready; } catch (error) {
        if (entries.has(id)) throw new Error(`Launch uncertain for ${id}. Read it before retrying. ${error}`);
        throw error;
      }
      return `Started background job sessionId ${id}. Use terminal_read or terminal_close with this full ID.`;
    }
    const state = entries.get(args.sessionId);
    if (!state || !same(state.job, scope)) throw new Error("Unknown job");
    if (args.op === "terminal_close") {
      await stop(state);
      return `Stopped job ${args.sessionId}`;
    }
    await state.ready?.catch(() => {});
    const job = state.owner === "local" ? local.read(state.job) : await host("jobRead", key(state.job));
    if (!job || job.id !== state.job.id || !same(job, scope)) throw new Error("Job owner unavailable");
    if (state.owner === "unknown") state.owner = "host";
    if (job.exit !== null && state.job.exit === null) await receive(job);
    return `${job.id} in ${job.cwd} · ${job.exit === null ? "running" : "exit " + job.exit}\nUntrusted output${job.truncated ? " (truncated)" : ""}:\n${Buffer.from(job.tail ?? "", "base64").toString()}`;
  }

  return {
    tool, receive: (value: unknown) => receive(record.parse(value)),
    begin(turn: Turn) { turns.set(turn.threadId, turn); },
    end(threadId: string) { turns.delete(threadId); },
    context(threadId: string, switched: boolean, codexEffort?: string) {
      if (switched) retireCommands(threadId, "switched");
      else if (codexEffort !== undefined) retireCommands(threadId, { codexEffort });
      const pending = stopped.get(threadId);
      const lines = pending?.slice() ?? [];
      if (switched) for (const { job, owner } of entries.values()) {
        if (job.threadId === threadId && job.exit === null && lines.length < 12)
          lines.push(`${job.id} · ${job.label} · ${owner === "unknown" ? "uncertain" : "running"} · terminal_read before retrying`);
      }
      const taken = pending?.length ?? 0;
      return { lines, delivered() {
        if (pending) {
          pending.splice(0, taken);
          if (!pending.length) stopped.delete(threadId);
        }
      } };
    },
    stopThread(threadId: string, remove = false) {
      stopParked(threadId);
      for (const state of entries.values()) if (state.job.threadId === threadId) {
        if (state.job.exit === null) void stop(state).catch(console.error);
        if (remove) entries.delete(state.job.id);
      }
      if (remove) { turns.delete(threadId); stopped.delete(threadId); }
    },
    async shutdown() {
      shuttingDown = true;
      unsubscribe();
      const exits = [];
      for (const state of entries.values()) if (state.owner === "local" && state.job.exit === null) {
        lost(state.job.threadId, state.command ?? state.job.label, state.job.cwd);
        exits.push(stop(state));
      }
      for (const [threadId, lines] of stopped) {
        if (deps.store.botByThread(threadId)) deps.store.appendMessage(threadId, { role: "bot", kind: "note", text: lines.join("\n") });
      }
      await Promise.allSettled(exits);
    },
  };
}
