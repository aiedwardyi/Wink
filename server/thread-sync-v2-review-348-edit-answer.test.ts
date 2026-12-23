import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { afterEach, expect, it } from "vitest";
import { handoffReferences, packHandoff } from "./switch-context.ts";
import { settledAsk } from "./ask-user.ts";
import { replyTurns } from "./pick-sources.ts";
import { composeUserTurnPrompt } from "./replies.ts";
import { answerText } from "../shared/open-question.ts";
import { prepareModelContext, planCompaction, replayUnits } from "./context-compaction.ts";
import type { Message } from "./store.ts";
import { removeTestData, testHome } from "./testing/test-home.ts";
import type { Snapshot, TestArgs, TestResult } from "./testing/thread-sync-v2-pc.ts";

const roots: string[] = [];
const syncPeers: Array<{ close(): Promise<void> }> = [];

const temp = (prefix = "branch-merge-") => {
  const dir = mkdtempSync(join(testHome(), prefix));
  roots.push(dir);
  return dir;
};

function pc(folder: string, deviceId: string, writer?: string) {
  const dataDir = temp(`pc-${deviceId}-`);
  const worker = new Worker(new URL("./testing/thread-sync-v2-pc.ts", import.meta.url), {
    workerData: { folder, dataDir, deviceId, enabled: true, legacy: false, auto: false, writer },
    env: { ...process.env, OMB_DATA_DIR: dataDir, OMB_THREAD_SYNC_V2: "1" },
    execArgv: ["--experimental-strip-types"],
  });
  let seq = 0;
  const pending = new Map<number, { resolve(value: TestResult): void; reject(error: Error): void }>();
  let gone: Error | undefined;
  worker.on("message", ({ id, value, error }: { id: number; value: TestResult; error?: string }) => {
    const req = pending.get(id);
    pending.delete(id);
    if (error) req?.reject(new Error(error));
    else req?.resolve(value);
  });
  worker.on("error", (error) => {
    gone = error instanceof Error ? error : new Error(String(error));
    for (const req of pending.values()) req.reject(gone);
    pending.clear();
  });
  const exited = new Promise<void>((resolve) => worker.on("exit", (code) => {
    gone = new Error(`worker exited (${code})`);
    for (const req of pending.values()) req.reject(gone);
    pending.clear();
    resolve();
  }));
  function call<T extends TestResult = TestResult>(method: string, args: TestArgs = {}): Promise<T> {
    if (gone) return Promise.reject(gone);
    return new Promise((resolve, reject) => {
      const id = ++seq;
      // SAFETY: Test callers match each fixture method with its response type.
      pending.set(id, { resolve: (value) => resolve(value as T), reject });
      worker.postMessage({ id, method, args });
    });
  }
  const handle = {
    call,
    dataDir,
    snapshot: () => call<Snapshot>("snapshot"),
    async close() {
      const timer = setTimeout(() => void worker.terminate(), 10_000);
      try {
        await call("close").catch(() => {});
        await exited;
      } finally {
        clearTimeout(timer);
      }
    },
  };
  syncPeers.push(handle);
  return handle;
}

function activeRows(snapshot: Snapshot): Message[] {
  const byId = new Map(snapshot.rows.map((row) => [row.id, row]));
  const chain: Message[] = [];
  const seen = new Set<string>();
  for (let id = snapshot.leaf; id && !seen.has(id); ) {
    seen.add(id);
    const row = byId.get(id);
    if (!row) break;
    chain.unshift(row);
    id = row.parentId ?? null;
  }
  return chain;
}

afterEach(async () => {
  await Promise.all(syncPeers.splice(0).map(peer => peer.close()));
  for (const dir of roots.splice(0)) removeTestData(dir);
});

it("keeps the right card open after editing a merged answer after handoff", async () => {
  const folder = temp();
  const a = pc(folder, "a");
  const b = pc(folder, "b");
  const t = Date.now() - 300_000;
  const question = (subtitle: string): Partial<Message> => ({
    kind: "options", card: { title: "Q", subtitle, options: ["Yes", "No"], askUser: true, staysOpen: true },
  });
  const lunch = await a.call<Message>("append", { role: "bot", at: t, patch: question("Book lunch?") });
  await a.call("flush");
  await b.call("pull");
  const dinner = await a.call<Message>("append", { role: "bot", at: t + 1000, patch: question("Book dinner?") });
  const instruction = "Use the south entrance.";
  await a.call("append", { role: "user", at: t + 2000, text: instruction });
  const answer = await b.call<Message>("append", { role: "user", text: "Yes", at: t + 3000, patch: { answersCard: lunch.id } });
  await b.call("patch", { id: lunch.id, patch: { card: { ...lunch.card!, answered: "Yes" } } });
  const report = await b.call<Message>("append", { role: "bot", text: "Attendance by workshop. ".repeat(1500), at: t + 4000 });
  await b.call<Message>("append", { role: "user", text: "How many in total?", at: t + 5000 });
  await b.call("append", { role: "bot", text: "Total attendance is 400.", at: t + 6000 });
  const summary = await prepareModelContext({
    messages: activeRows(await b.snapshot()), contextWindow: 8192, taskRecordText: "",
    summarize: async () => "SUMMARY\nThe conference attendance report is ready.",
  });
  if (summary.status !== "ready" || !summary.compaction) throw new Error("Expected a summary");
  expect(summary.compaction.coveredThroughId).toBe(report.id);
  const saved = await b.call<Message>("compaction", { compaction: summary.compaction });
  await b.call("flush");
  await a.call("pull");
  await a.call("flush");
  await b.call("pull");
  const current = await b.call<Message>("append", { role: "user", text: "Continue the plan." });
  const messages = activeRows(await b.snapshot());
  const ids = messages.map(row => row.id);
  expect(ids).toEqual(expect.arrayContaining([lunch.id, dinner.id, answer.id, saved.id, current.id]));
  expect(ids.indexOf(dinner.id)).toBeLessThan(ids.indexOf(answer.id));
  const named = answerText(messages, messages.find(row => row.id === lunch.id)!, "Yes");
  expect(named).toContain("Book lunch?");
  const excludeIds = new Set([current.id]);
  expect(replayUnits(messages, excludeIds, "User", messages, false).find(unit => unit.id === answer.id)?.text).toBe(named);
  const plan = planCompaction({
    messages, contextWindow: 128_000, retainUnits: true, ownerHandoff: true, excludeIds,
    referenceMessages: handoffReferences(messages, excludeIds),
  });
  const result = packHandoff({
    messages, current, plan, excludeIds, userName: "User", window: 128_000, now: Date.now(),
    driverKind: "codex", model: "test", request: current.text!, system: "Instructions",
  });
  expect(result.compactionId).toBe(saved.id);
  const transcript = result.transcript.map(row => row.text);
  expect(transcript.filter(text => text === instruction)).toHaveLength(1);
  expect(transcript.some(text => text.includes("Book dinner?"))).toBe(true);
  expect(transcript, JSON.stringify(transcript)).toContain(named);
  expect(settledAsk((await b.snapshot()).rows, dinner.id)).toBeNull();
  await b.call("append", { role: "bot", text: "Here is the plan." });

  // Edit the lunch tap itself. This is the same branch operation used by Edit and Retry.
  const edit = await b.call<Message>("branch", { id: answer.id, text: "No" });
  const snapshot = await b.snapshot();
  const path = activeRows(snapshot);
  expect(path.at(-1)?.id).toBe(edit.id);
  expect(path.some(row => row.id === dinner.id)).toBe(true);
  expect(path.some(row => row.id === answer.id)).toBe(false);
  const questionRow = path.find(row => row.id === lunch.id)!;
  const changed = answerText(path, questionRow, "No");
  expect(changed).toContain("Book lunch?");
  const picked = replyTurns(snapshot.rows, [edit.id], "").get(edit.id);
  expect.soft(picked?.question).toBe(lunch.card!.subtitle);
  expect.soft(composeUserTurnPrompt(edit.text!, { messages: path, userMessage: edit })).toBe(changed);
  expect.soft(settledAsk(snapshot.rows, dinner.id)).toBeNull();
  await b.call("head", { id: answer.id });
  const restored = await b.snapshot();
  expect(activeRows(restored).some(row => row.id === answer.id)).toBe(true);
  expect(settledAsk(restored.rows, dinner.id)).toBeNull();
}, 60_000);
