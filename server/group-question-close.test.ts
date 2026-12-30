import { afterEach, expect, it, vi } from "vitest";

import { chatListPage } from "./cold-thread.ts";
import { createGroupRoutes } from "./group-routes.ts";
import { applySyncedRows } from "./message-db.ts";
import { Store, usesRoomOrder, type Message } from "./store.ts";
import { countRows } from "./testing/count-rows.ts";

afterEach(() => vi.restoreAllMocks());

const fresh = () => new Store(() => ({ instanceId: "fake", model: "m" }));

async function dismiss(size: number, count: boolean) {
  const maker = fresh();
  const member = maker.createBot({}, { seedMessages: false });
  const group = maker.createGroup("Garden", [member.id]);
  const { id, threadId } = group;
  const from = { botId: member.id, name: member.name, color: "blue" };
  const rows = Array.from({ length: size }, (_, i): Message => ({
    id: `r${i}`, at: i, parentId: i ? `r${i - 1}` : null, role: "bot", kind: "text", from, text: "Earlier reply. ".repeat(24),
  }));
  const card: Message = {
    id: "ask", parentId: rows.at(-1)!.id, at: size, role: "bot", kind: "options", from,
    card: { title: "Which one?", subtitle: "Pick a color", options: ["Red", "Blue"], askUser: true, staysOpen: true },
  };
  applySyncedRows(threadId, [...rows, card], card.id);
  const store = fresh();
  const page = await chatListPage(store, threadId, 50, undefined, undefined, usesRoomOrder(group, threadId) ? "room" : true);
  expect(page?.messages.at(-1)?.id).toBe(card.id);
  expect(store.loaded(threadId)).toBe(false);
  const routes = createGroupRoutes({ store, clientMessage: (row: Message) => row } as unknown as Parameters<typeof createGroupRoutes>[0]);
  const work = count ? countRows() : undefined;
  const start = performance.now();
  const reply = await routes.closeCard(id, card.id, { dismissed: true });
  const ms = Math.round(performance.now() - start);
  const reads = work?.rows;
  vi.restoreAllMocks();
  expect(reply.status).toBe(200);
  expect(store.row(threadId, card.id)?.card?.dismissed).toBe(true);
  return { reads, ms, loaded: store.loaded(threadId) };
}

it("dismisses a group's newest question without reading old replies on the serving thread", async () => {
  const large = await dismiss(32_000, false);
  const small = await dismiss(6_000, true);
  expect(small.reads, JSON.stringify({ large, small })).toBeLessThan(500);
});
