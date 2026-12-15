import { describe, expect, it } from "vitest";

import { heldWorkerRuns } from "./worker-runs-held";
import { workerRuns } from "./worker-runs";
import type { Message } from "@/state/store";

const from: Message["from"] = { botId: "a", name: "A", color: "blue" };
const launch = (n: number): Message => ({ id: `launch${n}`, at: n, role: "bot", kind: "launch", from, text: `Launched JOB${n}\nLabel: JOB${n}\nSession: ${n}aaaaaaa-1` });
const note = (id: string, at: number, n: number, text: string, workerPermission?: "open" | "closed"): Message =>
  ({ id, at, role: "bot", kind: "note", from, workerSessionId: `${n}aaaaaaa-1`, workerPermission, text: `[pane ${n}aaaaaaa] [JOB${n}] from A (a): ${text}` });
const said = (id: string, at: number): Message => ({ id, at, role: "bot", kind: "text", text: id });
const tool = (id: string, at: number, ok?: boolean): Message => ({ id, at, role: "bot", kind: "activity", tool: { name: "Read", ok } });

describe("heldWorkerRuns", () => {
  it("keeps the same list while only words and tool steps arrive or change", () => {
    const chat = [launch(1), launch(2), note("wait", 3, 1, "PERMISSION: Review", "open"), tool("step", 4)];
    const first = heldWorkerRuns(chat, undefined);
    expect(first).toEqual(workerRuns(chat));
    const grown = [...chat.slice(0, 3), tool("step", 4, true), said("words", 5)];
    expect(heldWorkerRuns(grown, undefined)).toBe(first);
    expect(heldWorkerRuns([...grown, said("more", 6)], undefined)).toBe(first);
  });

  it("matches a full read after every kind of change", () => {
    const steps: ((chat: Message[]) => Message[])[] = [
      (chat) => [...chat, said("a", 10)],
      (chat) => [...chat, note("ask", 11, 1, "PERMISSION: Review", "open")],
      (chat) => [...chat, tool("b", 12)],
      (chat) => [...chat, note("shut", 13, 1, "PERMISSION CLOSED: Moved on", "closed")],
      (chat) => chat.map((message) => message.id === "ask" ? { ...message, workerPermissionSettled: true } : message),
      (chat) => [...chat, note("done", 14, 2, "DONE JOB2 branch=x sha=y dirty=no")],
      (chat) => chat.filter((message) => message.id !== "done"),
      (chat) => [...chat, launch(3), said("c", 16)],
      (chat) => [said("older", 0), ...chat],
      (chat) => chat.map((message) => message.id === "launch3" ? said("launch3", 15) : message),
    ];
    let chat: Message[] = [said("start", 0), launch(1), launch(2)];
    heldWorkerRuns(chat, undefined);
    for (const step of steps) {
      chat = step(chat);
      expect(heldWorkerRuns(chat, undefined)).toEqual(workerRuns(chat));
    }
    const older = [note("old", 1, 4, "PERMISSION: Review", "open")];
    expect(heldWorkerRuns(chat, older)).toEqual(workerRuns(chat, older));
    expect(heldWorkerRuns([], older)).toEqual(workerRuns([], older));
  });
});
