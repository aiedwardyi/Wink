import { afterEach, expect, it } from "vitest";
import { _resetSteerQueue, drainSteeredMessages, foldQueuedSends, queueMark, queueSteeredMessage } from "./steer-queue.ts";
import { Store } from "./store.ts";

afterEach(() => _resetSteerQueue());

/** What each turn is handed, as server/index.ts does it: the drained line starts the turn, and the lines that wait join it at the start (startClaimedTurn). */
function turns(lines: Array<[text: string, after: boolean, numbered?: boolean]>) {
  const store = new Store(() => ({ instanceId: "codex", model: "gpt-6.1", effort: "high" }));
  const { id, threadId } = store.createBot({}, { seedMessages: false });
  store.setActivity(id, "working", threadId);
  lines.forEach(([text, after, numbered = true], n) => queueSteeredMessage(id, threadId, text, { after, sendSeq: numbered ? n + 2 : undefined, sendId: `send-together-line-${n}` }, store));
  const handed: string[][] = [];
  for (let turn = 0; turn < lines.length; turn++) {
    store.setActivity(id, "idle", threadId);
    drainSteeredMessages(store, (_bot, _thread, _prompt, row) => {
      const mark = queueMark();
      const joined: { text?: string }[] = [];
      foldQueuedSends(store, id, threadId, mark, joined as never, true);
      handed.push([row!.text!, ...joined.map((line) => line.text!)]);
      store.setActivity(id, "working", threadId);
    });
  }
  return handed;
}

it("the bot reads a correction together with the line it corrects, also with a line put behind the reply", () => {
  const handed = turns([["Then send it to Kim", true], ["Make the title blue", false], ["No, make it red", false]]);
  expect(handed.find((turn) => turn.includes("Make the title blue"))).toContain("No, make it red");
});

it("the same two lines without one behind the reply", () => {
  expect(turns([["Make the title blue", false], ["No, make it red", false]])).toEqual([["Make the title blue", "No, make it red"]]);
});

it.each([
  [["behind", "typed", "typed too"], [["typed", "typed too"], ["behind"]]],
  [["behind", "phone", "typed"], [["behind", "phone", "typed"]]],
  [["behind", "typed", "phone"], [["typed"], ["behind", "phone"]]],
  [["typed", "behind", "typed too"], [["typed", "typed too"], ["behind"]]],
  [["phone", "behind", "typed"], [["phone", "typed"], ["behind"]]],
  [["behind", "phone", "behind too", "typed"], [["behind", "phone", "typed"], ["behind too"]]],
])("hands over %j in the turns %j", (sent, handed) => {
  expect(turns(sent.map((text) => [text, text.startsWith("behind"), text !== "phone"]))).toEqual(handed);
});
