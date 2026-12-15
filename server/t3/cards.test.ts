import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { afterEach, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeMessageDb } from "../message-db.ts";
import { requestPeerApproval } from "../peer-approval.ts";
import { Store } from "../store.ts";
import { removeTestData } from "../testing/test-home.ts";
import { chatCards } from "./cards.ts";

afterEach(() => { closeMessageDb(); removeTestData(DATA_DIR); });

function fixture() {
  const store = new Store(() => ({ instanceId: "codex", model: "sample" }));
  const from = store.createBot({ name: "Sample" });
  const other = store.createBot({ name: "Helper" });
  const bus = { store, broadcast: () => {} };
  const routine = vi.fn(() => true);
  return { store, from, other, bus, routine, ...chatCards(store, bus, routine) };
}

it("sends a peer decision to its original request only once in the source thread", async () => {
  const { store, from, other, bus, routine, respondCard } = fixture();
  const decision = requestPeerApproval(bus, from, other, "Check the layout", "ask_bot");
  const id = store.messagesFor(from.threadId).at(-1)!.card!.requestId!;
  const res = new ServerResponse(new IncomingMessage(new Socket()));
  expect(respondCard(res, other.threadId, id, "allow")).toBeUndefined();
  expect(respondCard(res, from.threadId, id, "allow")).toMatchObject({ ok: true });
  expect(await decision).toBe("allow");
  expect(() => respondCard(res, from.threadId, id, "deny")).toThrow(/unavailable/);
  expect(routine).not.toHaveBeenCalled();
});

it("routes a routine to the routine service, leaving native requests alone", () => {
  const { store, from, routine, respondCard } = fixture();
  const { threadId } = from;
  const row = store.appendMessage(threadId, { role: "bot", kind: "options",
    card: { requestId: "schedule", title: "Schedule", subtitle: "Weekly", options: [], routineRequest: {
      version: 1, botId: from.id, threadId, createdAt: 1, requestId: "schedule",
      operation: { action: "pause", routineId: "weekly", expectedUpdatedAt: 1 },
    } } });
  const res = new ServerResponse(new IncomingMessage(new Socket()));
  expect(respondCard(res, threadId, "native", "allow")).toBeUndefined();
  respondCard(res, threadId, "schedule", "deny");
  store.patchRow(threadId, row.id, { card: { ...row.card!, answered: "deny" } });
  expect(() => respondCard(res, threadId, "schedule", "allow")).toThrow(/unavailable/);
  expect(routine).toHaveBeenCalledExactlyOnceWith(res, expect.objectContaining({ botId: from.id, threadId, requestId: "schedule", behavior: "deny" }));
});

it("records a posted choice only after acceptance and refuses a second answer", () => {
  const { store, from, answerCard } = fixture();
  const { threadId } = from;
  const row = store.appendMessage(threadId, { role: "bot", kind: "options",
    card: { askUser: true, title: "Question", subtitle: "Which size?", options: ["Small", "Large"] } });
  const accept = answerCard(threadId, row.id, "Small");
  expect(store.row(threadId, row.id)?.card?.answered).toBeUndefined();
  accept();
  expect(store.row(threadId, row.id)?.card?.answered).toBe("Small");
  expect(() => answerCard(threadId, row.id, "Large")).toThrow(/unavailable/);
});
