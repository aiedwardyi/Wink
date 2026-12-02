import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { answerAsk, createAppGate, createDecisionProof, DECISION_HEADER, type AppAsk } from "./computer-apps.ts";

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
    const allowed = apps.ask(notepad, "h1").then((value) => (settled = true) && value);
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(apps.pending()).toEqual([expect.objectContaining({ app: "notepad", botId: "b1" })]);
    apps.answer(asks[0]!.id, "allow");
    expect(await allowed).toBe(true);
    expect(remembered.get("b1")).toEqual(["notepad"]);
    expect(await apps.ask({ ...notepad, threadId: "t2" }, "h2")).toBe(true);
    expect(asks).toHaveLength(1);
  });

  it("Just once lasts for this turn's hold only", async () => {
    const { apps, asks } = gate();
    const first = apps.ask(notepad, "h1");
    apps.answer(asks[0]!.id, "once");
    expect(await first).toBe(true);
    expect(await apps.ask(notepad, "h1")).toBe(true);
    const next = apps.ask(notepad, "h2");
    expect(asks).toHaveLength(2);
    apps.answer(asks[1]!.id, "deny");
    expect(await next).toBe(false);
    apps.endTurn("h1");
    const later = apps.ask(notepad, "h1");
    expect(asks).toHaveLength(3);
    apps.endTurn("h1");
    expect(await later).toBe(false);
  });

  it("Don't allow, Stop and no answer all refuse", async () => {
    const { apps, asks } = gate(20);
    const denied = apps.ask(notepad, "h1");
    apps.answer(asks[0]!.id, "deny");
    expect(await denied).toBe(false);
    const stopped = apps.ask(notepad, "h1");
    apps.endTurn("h1");
    expect(await stopped).toBe(false);
    expect(await apps.ask(notepad, "h1")).toBe(false);
    expect(apps.pending()).toEqual([]);
  });
});

describe("the person's answer", () => {
  const bootToken = `Bearer ${"a".repeat(48)}`;

  it("takes only the desktop window's proof, never a bearer token tools hold", async () => {
    const { apps, asks } = gate();
    const proof = createDecisionProof();
    const pending = apps.ask(notepad, "h1");
    const body = () => ({ id: asks[0]!.id, decision: "allow" });
    for (const header of [undefined, bootToken, "b".repeat(48), [proof.secret], `${proof.secret}x`]) {
      expect(answerAsk(apps, proof, header, body()).status).toBe(403);
    }
    expect(apps.pending()).toHaveLength(1);
    expect(answerAsk(apps, proof, proof.secret, { id: asks[0]!.id, decision: "maybe" }).status).toBe(400);
    expect(answerAsk(apps, proof, proof.secret, body())).toEqual({ status: 200, body: {} });
    expect(await pending).toBe(true);
    expect(answerAsk(apps, proof, proof.secret, body()).status).toBe(404);
  });

  it("keeps the proof out of every env and config a tool could read", () => {
    const proof = createDecisionProof();
    expect(Object.values(process.env)).not.toContain(proof.secret);
    const index = readFileSync(join(import.meta.dirname, "index.ts"), "utf8");
    expect(index.match(/decisionProof\.secret/g)).toEqual(["decisionProof.secret"]);
    expect(index).toContain('utilityParentPort?.postMessage({ type: "wink:decision-proof", secret: decisionProof.secret });');
    expect(index).toContain("answerAsk(computerApps, decisionProof, req.headers[DECISION_HEADER], await readBody(req))");
    expect(DECISION_HEADER).toBe("x-wink-decision");
  });
});
