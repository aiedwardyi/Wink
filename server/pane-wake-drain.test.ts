import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";

import { finalPaneDelivery, PaneDeliveries, planPaneDelivery } from "./pane-delivery.ts";
import * as paneWakes from "./pane-wake.ts";
import { Store } from "./store.ts";
import { holdOtherNotes, webhookWake, webhookWork } from "./webhook-work.ts";

async function burst(window: number, count: number, length: number) {
  const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
  const line = source.match(/if \(paneNoteTurnThreads\.has\(event\.threadId\)\) paneWake\.completed\(.*\);/)![0];
  const complete = new Function("scope", `with (scope) { ${line} }`);
  const store = new Store(() => ({ instanceId: "fixture", model: "m" }));
  const bot = store.createBot();
  const { id, threadId } = bot;
  const task = store.taskByThread(id, threadId)!;
  const turns: string[][] = [];
  const paneWake = new paneWakes.PaneWakeScheduler({
    enabled: () => paneWakes.paneWakeEnabled(store, id, threadId),
    busy: () => false,
    hasNotes: () => paneWakes.wakeNoteWaiting(store, id, threadId),
    closedByBot: async () => false,
    wake: () => {
      const rows = store.activePath(threadId);
      const webhook = webhookWake(rows.toReversed(), task);
      const skip = new Set<string>();
      store.holdPaneNotes(id, threadId, holdOtherNotes(rows, task, skip, webhook, false));
      const plan = planPaneDelivery(rows, skip, task, window, undefined, "here");
      store.holdPaneNotes(id, threadId, plan.pendingIds);
      const prompt = [...plan.notes, paneWakes.PANE_WAKE_PROMPT].join("\n\n");
      const { ids } = finalPaneDelivery(plan, { window, prompt, text: prompt, system: "", systemUpdate: "", woken: true });
      turns.push(ids);
      store.markPaneNotesDelivered(id, threadId, ids.at(-1), ids);
      complete({ ...paneWakes, store, bot, paneWake, paneNoteTurnThreads: new Set([threadId]),
        event: { threadId, ok: true }, stopped: false, origin: undefined, webhookWork, took: ids.length > 0 });
      paneWake.settled();
    },
  });
  vi.useFakeTimers();
  try {
    const reports = Array.from({ length: count }, () => {
      const pane = randomUUID();
      const text = `[pane ${pane.slice(0, 8)}] from Teacher (teacher): DONE ${pane} branch=x sha=y dirty=no\n${"가".repeat(length)}`;
      const row = store.appendMessage(threadId, { role: "bot", kind: "note", text, origin: "here", workerSessionId: pane });
      paneWake.noteArrived(id, threadId, pane);
      return row.id;
    });
    await vi.advanceTimersByTimeAsync(paneWakes.PANE_WAKE_DEBOUNCE_MS);
    expect(turns).toEqual([reports.slice(0, -1)]);
    expect(paneWakes.heldPaneNoteWaiting(store, id, threadId, () => true)).toBe(true);
    expect(planPaneDelivery(store.activePath(threadId), new Set(), task, window).ids).toEqual(reports.slice(-1));
    await vi.runOnlyPendingTimersAsync();
    const delivered = turns.map(ids => ids.map(key => reports.indexOf(key)));
    expect.soft(delivered, `window ${window}`).toEqual([reports.slice(0, -1).map((_, i) => i), [count - 1]]);
  } finally {
    vi.useRealTimers();
  }
}

it("drains ordinary reports when the last one needs another turn", async () => {
  await burst(8192, 2, 3500);
  await burst(128_000, 9, 5000);
});

it.each([
  { end: "took a note", took: true, stopped: false, wakes: true },
  { end: "took none", took: false, stopped: false, wakes: false },
  { end: "was stopped", took: true, stopped: true, wakes: false },
])("wakes for the reports left behind only after a turn that moved on: $end", ({ took, stopped, wakes }) => {
  const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
  const line = source.match(/if \(paneNoteTurnThreads\.has\(event\.threadId\)\) paneWake\.completed\(.*\);/)![0];
  const store = new Store(() => ({ instanceId: "fixture", model: "m" }));
  const bot = store.createBot();
  const { id, threadId } = bot;
  const row = store.appendMessage(threadId, { role: "bot", kind: "note", text: "[pane aaaaaaaa] DONE", origin: "here" });
  store.holdPaneNotes(id, threadId, [row.id]);
  const completed = vi.fn();
  new Function("scope", `with (scope) { ${line} }`)({ ...paneWakes, store, bot, paneWake: { completed }, paneNoteTurnThreads: new Set([threadId]),
    event: { threadId, ok: true, promptAccepted: true }, stopped, origin: undefined, webhookWork, took });
  expect(completed.mock.lastCall![4]()).toBe(wakes);
});

it("knows whether a turn took a note, also when it ends before its handle is back", async () => {
  const deliveries = new PaneDeliveries({ markPaneNotesDelivered: vi.fn() });
  const send = async () => ({ turnId: "turn" });
  for (const [ids, accepted, took] of [[["note"], true, true], [["note"], false, false], [[], true, false]] as const) {
    await deliveries.dispatch("bot", "chat", [...ids], send);
    expect(deliveries.complete("chat", "turn", accepted)).toBe(took);
    let early: boolean | undefined;
    await deliveries.dispatch("bot", "chat", [...ids], async () => {
      early = deliveries.complete("chat", "turn", accepted);
      return send();
    });
    expect(early).toBe(took);
  }
  expect(deliveries.complete("chat", "turn", true)).toBe(false);
});
