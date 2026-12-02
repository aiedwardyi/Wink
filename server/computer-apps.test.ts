import { describe, expect, it } from "vitest";

import { createAppGate, type AppAsk } from "./computer-apps.ts";

function gate(timeoutMs?: number) {
  const remembered = new Map<string, string[]>();
  const asks: AppAsk[] = [];
  const apps = createAppGate({
    remembered: (botId) => remembered.get(botId) ?? [],
    remember: (botId, app) => remembered.set(botId, [...(remembered.get(botId) ?? []), app]),
    asked: (ask) => asks.push(ask),
    timeoutMs,
  });
  return { apps, asks, remembered };
}

const notepad = { botId: "b1", threadId: "t1", app: "notepad", label: "Notepad" };

describe("per-app computer consent", () => {
  it("blocks until the person answers, and Allow remembers the app for the bot", async () => {
    const { apps, asks, remembered } = gate();
    let settled = false;
    const allowed = apps.ask(notepad).then((value) => (settled = true) && value);
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(apps.pending()).toEqual([expect.objectContaining({ app: "notepad", botId: "b1" })]);
    apps.answer(asks[0]!.id, "allow");
    expect(await allowed).toBe(true);
    expect(remembered.get("b1")).toEqual(["notepad"]);
    expect(await apps.ask({ ...notepad, threadId: "t2" })).toBe(true);
    expect(asks).toHaveLength(1);
  });

  it("Just once lasts for this turn only", async () => {
    const { apps, asks } = gate();
    const first = apps.ask(notepad);
    apps.answer(asks[0]!.id, "once");
    expect(await first).toBe(true);
    expect(await apps.ask(notepad)).toBe(true);
    apps.endTurn("b1", "t1");
    const next = apps.ask(notepad);
    expect(asks).toHaveLength(2);
    apps.answer(asks[1]!.id, "deny");
    expect(await next).toBe(false);
  });

  it("Don't allow, Stop and no answer all refuse", async () => {
    const { apps, asks } = gate(20);
    const denied = apps.ask(notepad);
    apps.answer(asks[0]!.id, "deny");
    expect(await denied).toBe(false);
    const stopped = apps.ask(notepad);
    apps.endTurn("b1", "t1");
    expect(await stopped).toBe(false);
    expect(await apps.ask(notepad)).toBe(false);
    expect(apps.pending()).toEqual([]);
  });
});
