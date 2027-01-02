import { describe, expect, it } from "vitest";

import { pathPlaces, placed, trackPlaces } from "../shared/path-rows.ts";
import { deliveredReactionKeys, promptWithReactions } from "../shared/reactions.ts";
import { closedAskNotes, settledAsk } from "./ask-user.ts";
import { coldLoad, sentRow } from "./cold-thread.ts";
import { planCompaction, repairTarget, routineCardsSinceLastUserTurn, supersededCompactionIds } from "./context-compaction.ts";
import { delegationContext } from "./delegation-context.ts";
import { roomEchoesSinceLastUserTurn } from "./one-mind.ts";
import { replyTurns } from "./pick-sources.ts";
import { userProjectTexts } from "./project-folder.ts";
import { backPrompt, chatLines } from "./rest-back.ts";
import { Store, type Message } from "./store.ts";
import { chatMemory, countSessionToolRounds } from "./turn-context.ts";

const selection = () => ({ instanceId: "claude", model: "opus" });
const NONE = new Set<string>();

it("appends a different kind of row without walking all the earlier places", () => {
  const rows = Array.from({ length: 1_000 }, () => true);
  trackPlaces(rows);
  const picked = pathPlaces(rows, (row) => row);
  let reads = 0;
  Object.defineProperty(picked, 0, { get: () => (reads++, 0) });
  placed(rows, rows.push(false) - 1);
  expect(reads).toBe(0);
});

type Row = Omit<Message, "id" | "at">;
const summary = (coveredThroughId: string): Row => ({
  role: "bot", kind: "compaction",
  compaction: { v: 1, summary: "The harbor plan so far", coveredThroughId, firstKeptId: null, contextWindow: 200_000, estimatedTokensBefore: 900, sourceMessageCount: 1 },
});
const kinds: Array<(n: number, last: string | undefined) => Row> = [
  (n) => ({ role: "user", kind: "text", text: `Look at C:/work/harbor-${n} next` }),
  (n) => ({ role: "bot", kind: "text", text: `Crane ${n} is painted` }),
  (n) => ({ role: "bot", kind: "text", text: `Pier ${n} is dry` }),
  (n) => ({ role: "bot", kind: "activity", tool: { name: "Write", ok: true, writes: [`C:/work/harbor/${n}.md`] } } as Row),
  (n) => ({ role: "bot", kind: "options", card: { title: "Question", subtitle: `Paint crane ${n}?`, options: ["Yes", "No"], askUser: true } } as unknown as Row),
  (n) => ({ role: "bot", kind: "text", text: `Said in the room ${n}`, roomEcho: { groupId: "g1" } }),
  (n) => ({ role: "bot", kind: "routine.run", routineRun: { runId: `r${n}`, routineId: "r", routineName: `Tide check ${n}`, status: "missed", finishedAt: n } } as unknown as Row),
  (_n, last) => last ? summary(last) : { role: "bot", kind: "text", text: "Nothing to shorten" },
];

/** What a send reads of the chat before its prompt is handed over. */
function sendReads(messages: Message[]) {
  const last = messages.at(-1);
  return {
    memory: chatMemory({ record: null, messages, cwd: "C:/work" }),
    asks: closedAskNotes(messages, last?.text ?? "", last?.role === "user" ? last.id : undefined),
    rounds: countSessionToolRounds(messages),
    superseded: [...supersededCompactionIds(messages, messages.findLast((row) => row.kind === "compaction")?.id ?? null)],
    routines: routineCardsSinceLastUserTurn(messages, NONE),
    echoes: roomEchoesSinceLastUserTurn(messages, NONE, "Ada"),
    folders: userProjectTexts(messages),
    delegation: [...delegationContext([], messages)],
    reactions: deliveredReactionKeys(messages),
    prompt: promptWithReactions("go on", messages, "Ada"),
    plan: planCompaction({ messages, contextWindow: 200_000 }),
  };
}

function walked(store: Store, threadId: string): Message[] {
  const byId = new Map(store.messagesFor(threadId).map((row) => [row.id, row]));
  const path: Message[] = [];
  for (let id = store.activePath(threadId).at(-1)?.id ?? null; id; id = byId.get(id)?.parentId ?? null) path.unshift(byId.get(id)!);
  return path;
}

describe("rows a chat keeps found", () => {
  it("gives 20 chats the prompt parts a whole read gives, after lines, edits, marks and branches", () => {
    const store = new Store(selection);
    for (let chat = 0; chat < 20; chat++) {
      let seed = chat + 1;
      const pick = (count: number) => (seed = (seed * 48271) % 2147483647) % count;
      const { threadId } = store.createBot({ name: `Bot ${chat}` }, { seedMessages: false });
      for (let step = 0; step < 120; step++) {
        const path = store.activePath(threadId);
        const at = path[pick(path.length || 1)];
        const act = pick(12);
        if (at && act === 0) store.patchMessage(threadId, at.id, { reactions: [{ emoji: "👍", by: "user" }] });
        else if (at && act === 1) store.patchMessage(threadId, at.id, at.card ? { card: { ...at.card, answered: "Yes" } } : { text: `Changed ${step}` });
        else if (at?.role === "user" && act === 2) store.branchMessage(threadId, at.id, `Go to C:/work/other-${step}`);
        else if (at && act === 3) store.setActiveLeaf(threadId, at.id);
        else store.appendMessage(threadId, kinds[pick(kinds.length)]!(step, path.at(-1)?.id));
        if (pick(3)) continue;
        const kept = store.activePath(threadId);
        const whole = walked(store, threadId);
        expect(kept).toEqual(whole);
        expect(sendReads(kept)).toEqual(sendReads(whole));
      }
    }
  });

  it("reads no old line of the bot's again once the chat grew or a card changed", () => {
    const store = new Store(selection);
    const { threadId } = store.createBot({}, { seedMessages: false });
    const append = (row: Row) => store.appendMessage(threadId, row);
    for (let n = 0; n < 40; n++) for (const kind of kinds.slice(0, 7)) append(kind(n, undefined));
    append(summary(store.activePath(threadId).at(-1)!.id));
    append(kinds[0]!(41, undefined));
    const reads = () => {
      const messages = store.activePath(threadId);
      chatMemory({ record: null, messages, cwd: "C:/work" });
      countSessionToolRounds(messages);
      supersededCompactionIds(messages, null);
      userProjectTexts(messages);
      delegationContext([], messages);
      deliveredReactionKeys(messages);
      roomEchoesSinceLastUserTurn(messages, NONE, "Ada");
      routineCardsSinceLastUserTurn(messages, NONE);
      void [...store.notesBack(threadId)];
    };
    reads();
    const card = store.messagesFor(threadId).find((row) => row.kind === "options")!;
    const old = store.messagesFor(threadId).filter((row) => row.role === "bot" && row.kind === "text" && !row.roomEcho);
    const read = new Set<Message>();
    for (const row of old) for (const key of ["kind", "role", "card", "reactions", "recorded", "tool", "comm", "roomEcho"] as const) {
      const value = row[key];
      Object.defineProperty(row, key, { enumerable: value !== undefined, get: () => { read.add(row); return value; } });
    }
    append(kinds[1]!(42, undefined));
    store.patchMessage(threadId, card.id, { card: { ...card.card!, answered: "Yes" } });
    append(kinds[0]!(43, undefined));
    reads();
    expect(old).toHaveLength(80);
    expect([...read].map((row) => row.text)).toEqual([]);
  });

  it("reads no line of a loaded chat again for the first line after the load", () => {
    const from = new Store(selection);
    const { threadId } = from.createBot({}, { seedMessages: false });
    for (let n = 0; n < 40; n++) for (const kind of kinds.slice(0, 7)) from.appendMessage(threadId, kind(n, undefined));
    const messages = from.messagesFor(threadId).map((row) => ({ ...row }));
    const store = new Store(selection);
    store.adopt(threadId, { messages, activeLeafId: from.activeLeaf(threadId), chars: 0 });
    let reads = 0;
    for (const row of messages) {
      const { kind } = row;
      Object.defineProperty(row, "kind", { enumerable: true, get: () => { reads++; return kind; } });
    }
    store.appendMessage(threadId, kinds[1]!(41, undefined));
    expect(store.activePath(threadId)).toHaveLength(281);
    expect(reads).toBe(0);
  });

  it("finds every kind of row while a chat loads, so its first send reads no old line", async () => {
    const from = new Store(selection);
    const { threadId } = from.createBot({}, { seedMessages: false });
    for (let n = 0; n < 40; n++) for (const kind of kinds.slice(0, 7)) from.appendMessage(threadId, kind(n, undefined));
    from.appendMessage(threadId, summary(from.activeLeaf(threadId)!));
    from.appendMessage(threadId, kinds[0]!(41, undefined));
    const card = from.appendMessage(threadId, kinds[4]!(41, undefined));
    const answer = from.appendMessage(threadId, { role: "user", kind: "text", text: "Yes", answersCard: card.id });
    from.branchMessage(threadId, answer.id, "No");
    const store = new Store(selection);
    await coldLoad(store, threadId);
    const old = store.messagesFor(threadId).filter((row) => row.role === "bot" && row.kind === "text" && !row.roomEcho);
    let reads = 0;
    for (const row of old) for (const key of ["kind", "role", "card", "reactions", "recorded", "tool", "comm", "roomEcho", "sendId"] as const) {
      const value = row[key];
      Object.defineProperty(row, key, { enumerable: value !== undefined, get: () => { reads++; return value; } });
    }
    const messages = store.activePath(threadId);
    await sentRow(store, threadId, "new");
    settledAsk(store.messagesFor(threadId), card.id, messages);
    replyTurns(store.messagesFor(threadId), [messages.at(-1)!.id], "");
    chatMemory({ record: null, messages, cwd: "C:/work" });
    closedAskNotes(messages, "No", messages.at(-1)!.id);
    countSessionToolRounds(messages);
    supersededCompactionIds(messages, null);
    userProjectTexts(store.messagesFor(threadId));
    delegationContext([], messages);
    deliveredReactionKeys(messages);
    roomEchoesSinceLastUserTurn(messages, NONE, "Ada");
    routineCardsSinceLastUserTurn(messages, NONE);
    expect(old).toHaveLength(80);
    expect(messages).toHaveLength(284);
    expect(reads).toBe(0);
  });

  it("settles a tapped card from that card on, however long the chat above it is", () => {
    const store = new Store(selection);
    const { threadId } = store.createBot({}, { seedMessages: false });
    const append = (row: Row) => store.appendMessage(threadId, row);
    append(kinds[1]!(0, undefined));
    const first = append(kinds[0]!(0, undefined));
    store.branchMessage(threadId, first.id, "Go to C:/work/other");
    for (let n = 0; n < 40; n++) for (const kind of kinds.slice(0, 7)) append(kind(n, undefined));
    const above = [...store.messagesFor(threadId)];
    const card = append(kinds[4]!(41, undefined));
    const settle = () => settledAsk(store.messagesFor(threadId), card.id, store.activePath(threadId));
    expect(settle()).toBeNull();
    closedAskNotes(store.activePath(threadId), "Go on");
    const read = new Set<Message>();
    for (const row of above) for (const key of ["id", "parentId", "role", "kind", "text", "card"] as const) {
      const value = row[key];
      Object.defineProperty(row, key, { enumerable: value !== undefined, get: () => { read.add(row); return value; } });
    }
    const answer = append({ role: "user", kind: "text", text: "Yes", answersCard: card.id });
    read.clear();
    expect(settle()?.answer).toBe(answer);
    expect(read.size).toBeLessThan(5);
    read.clear();
    closedAskNotes(store.activePath(threadId), "Yes", answer.id);
    expect([...read].filter((row) => row.kind !== "options")).toEqual([]);
  });

  it("finds what an answer answers without reading the chat above its card", () => {
    const store = new Store(selection);
    const { threadId } = store.createBot({}, { seedMessages: false });
    const append = (row: Row) => store.appendMessage(threadId, row);
    const first = append(kinds[0]!(0, undefined));
    store.branchMessage(threadId, first.id, "Go to C:/work/other");
    for (let n = 0; n < 40; n++) for (const kind of kinds.slice(0, 7)) append(kind(n, undefined));
    const above = [...store.messagesFor(threadId)];
    const answered = (n: number) => {
      append(kinds[0]!(n, undefined));
      const card = append(kinds[4]!(n, undefined));
      const answer = append({ role: "user", kind: "text", text: "Yes" });
      return { card, found: () => replyTurns(store.messagesFor(threadId), [answer.id], "").get(answer.id) };
    };
    const before = answered(41);
    expect(before.found()?.cardId).toBe(before.card.id);
    const read = new Set<Message>();
    for (const row of above) for (const key of ["id", "parentId", "role", "kind", "text"] as const) {
      const value = row[key];
      Object.defineProperty(row, key, { enumerable: value !== undefined, get: () => { read.add(row); return value; } });
    }
    const now = answered(42);
    expect(now.found()?.cardId).toBe(now.card.id);
    expect([...read].filter((row) => row.kind !== "options").length).toBeLessThan(5);
  });

  it("reads the words and files of an old line once, however often the chat is sent to", () => {
    const store = new Store(selection);
    const { threadId } = store.createBot({}, { seedMessages: false });
    const append = (row: Row) => store.appendMessage(threadId, row);
    for (let n = 0; n < 40; n++) for (const kind of kinds) append(kind(n, store.activePath(threadId).at(-1)?.id));
    const old = [...store.messagesFor(threadId)];
    const send = (n: number) => {
      append(kinds[0]!(n, undefined));
      const messages = store.activePath(threadId);
      return {
        folders: userProjectTexts(messages).length,
        memory: chatMemory({ record: null, messages, cwd: "C:/work" }),
        repair: repairTarget(messages),
        superseded: supersededCompactionIds(messages, null).size,
        back: backPrompt([{ text: "Paint it red" }], chatLines(messages), "Go on"),
      };
    };
    const { memory } = send(41);
    const reads = { id: 0, text: 0, tool: 0 };
    for (const row of old) for (const key of ["id", "text", "tool"] as const) {
      const value = row[key];
      Object.defineProperty(row, key, { enumerable: value !== undefined, get: () => { reads[key]++; return value; } });
    }
    const now = send(42);
    expect(now).toMatchObject({ folders: 42, memory });
    expect(reads.text + reads.tool).toBeLessThan(10);
    expect(reads.id).toBeLessThan(3 * 40);
  });

  it("reads a saved summary once, however often the chat grows", () => {
    const store = new Store(selection);
    const { threadId } = store.createBot({}, { seedMessages: false });
    for (let n = 0; n < 5; n++) {
      const { id } = store.appendMessage(threadId, kinds[0]!(n, undefined));
      store.appendMessage(threadId, summary(id));
    }
    let reads = 0;
    for (const row of store.messagesFor(threadId)) {
      const { compaction } = row;
      Object.defineProperty(row, "compaction", { enumerable: compaction !== undefined, get: () => { reads++; return compaction; } });
    }
    const send = () => {
      const messages = store.activePath(threadId);
      supersededCompactionIds(messages, null);
      countSessionToolRounds(messages);
    };
    send();
    reads = 0;
    store.appendMessage(threadId, kinds[0]!(6, undefined));
    send();
    expect(reads).toBe(0);
  });
});
