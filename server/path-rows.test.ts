import { describe, expect, it } from "vitest";

import { deliveredReactionKeys, promptWithReactions } from "../shared/reactions.ts";
import { closedAskNotes } from "./ask-user.ts";
import { planCompaction, routineCardsSinceLastUserTurn, supersededCompactionIds } from "./context-compaction.ts";
import { delegationContext } from "./delegation-context.ts";
import { roomEchoesSinceLastUserTurn } from "./one-mind.ts";
import { userProjectTexts } from "./project-folder.ts";
import { Store, type Message } from "./store.ts";
import { chatMemory, countSessionToolRounds } from "./turn-context.ts";

const selection = () => ({ instanceId: "claude", model: "opus" });
const NONE = new Set<string>();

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
});
