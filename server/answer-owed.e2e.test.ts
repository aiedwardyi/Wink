import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

import type { Message } from "./store.ts";
import { answers, api, end, held, home, idle, inApp, letGo, newBot, prompts, until } from "./testing/report-wake-host.ts";

let seq = 0;
const words = "The left take.";
const question = "Please check which duet take we used.";
const replies = (rows: Message[]) => rows.filter(row => row.role === "bot" && row.kind === "text" && !row.comm);
const only = (text: string) => text.includes("Reply only. The work may already be done.");

async function duet(hold = false) {
  const name = "song" + ++seq;
  const lead = await newBot("Leader" + seq);
  const mate = await newBot("Singer" + seq);
  const { threadId } = mate;
  const before = prompts().length;
  const sent = () => prompts().slice(before);
  const path = `bots/${mate.id}/messages`;
  const rows = async (): Promise<Message[]> => (await api(`threads/${threadId}/messages`)).messages;
  answers(words);
  await api(`bots/${mate.id}`, "PATCH", { modelSelection: { instanceId: "scripted", model: "claude-fake" } });
  await api(`bots/${lead.id}/messages`, "POST", { text: "Find the take hold:lead" + name });
  const leadTurn = await held("lead" + name);
  const asked = api("internal/ask-bot", "POST", { toBotId: mate.id, message: "Which take? hold:" + name }, {
    authorization: `Bearer ${leadTurn.env.OMB_COMMS_TOKEN}`,
  });
  const job = await Promise.race([held(name), asked.then(result => { throw Error(JSON.stringify(result)); })]);
  const text = hold ? question + " hold:reply" + name : question;
  const send = (line: string, after = false) => api(path, "POST", { text: line, ...(after && { deliver: "after" }) });
  const first = await send(text);
  expect(first).toMatchObject({ steered: true });
  const id = first.message.id;
  const row = (extra: Partial<Message>) => inApp({ chat: { threadId, append: { role: "bot", kind: "text", text: words, ...extra } } });
  const release = async () => {
    writeFileSync(join(home, "holds", name + ".read"), "");
    letGo(job);
    expect(await asked).toMatchObject({ replied: true, text: expect.stringContaining(words) });
    letGo(leadTurn);
  };
  // no bot is busy either in the moment between the turn and its second look
  const finish = async (looks = 0) => {
    await release();
    if (looks) await until(() => expect(sent().filter(only)).toHaveLength(looks));
    await idle();
  };
  const running = async () => {
    await release();
    const gate = join(home, "holds", "reply" + name);
    await until(() => expect(existsSync(gate + ".argv")).toBe(true));
    writeFileSync(gate + ".read", "");
    return async () => { writeFileSync(gate, ""); await idle(); };
  };
  return { id, mate, threadId, text, send, rows, row, sent, release, finish, running };
}

it("answers a line the engine read during another bot's request exactly once", async () => {
  const h = await duet();
  await h.finish(1);
  const rows = await h.rows();
  expect(rows.filter(row => row.role === "user" && row.text === h.text)).toHaveLength(1);
  expect(replies(rows).map(row => row.text)).toEqual([words]);
  const requests = h.sent().filter(text => text.includes(h.text));
  expect(requests).toHaveLength(2);
  expect(requests[0]).toMatch(/<user\d+>/);
  expect(requests[1]).toContain("Reply only.");
  expect(requests[1]!.split(h.text)).toHaveLength(2);
});

it.each(["fast", "receipt", "reaction", "alarm", "note", "wrong tag", "edit", "delete", "stop"])("checks the chat again after %s", async kind => {
  const h = await duet();
  const { id, threadId } = h;
  if (kind === "fast" || kind === "receipt") {
    const receipt = kind === "receipt";
    await h.row({ text: receipt ? "On it." : words, quick: { state: "answer", askId: "ping", covers: [id], ...(receipt && { receipt: true }) } });
  } else if (kind === "reaction") await inApp({ chat: { threadId, id, patch: { reactions: [{ by: h.mate.id, emoji: "👍" }] } } });
  else if (kind === "edit") await inApp({ chat: { threadId, id, patch: { text: "New words" } } });
  else if (kind === "delete") await inApp({ chat: { threadId } });
  else if (kind === "stop") await inApp({ chat: { threadId, id, patch: { stopped: true } } });
  else await h.row({ replyToId: id, replyTurnId: kind, turnStart: kind === "note" || kind === "alarm" ? kind : "typed" });
  const looks = kind === "receipt" ? 1 : 0;
  await h.finish(looks);
  expect(h.sent().filter(only)).toHaveLength(looks);
  const visible = replies(await h.rows()).filter(row => row.text === words);
  expect(visible).toHaveLength(["edit", "delete", "stop", "reaction"].includes(kind) ? 0 : 1);
});

it.each([
  ["Can you verify the fix visually?", false], ["Was the bass louder too?", false], ["Which one?", false],
  ["Can you verify the fix visually?", true],
] as const)("answers the earlier line once before a normal turn for %s (answer running %s)", async (next, running) => {
  const h = await duet(running);
  const release = running ? await h.running() : h.release;
  const name = "next" + seq;
  expect(await h.send(next + " hold:" + name, !running)).toMatchObject({ queued: true });
  const done = release();
  const work = await held(name);
  const requests = h.sent().filter(text => text.includes(next));
  expect(requests).toHaveLength(1);
  expect(only(requests[0]!)).toBe(false);
  expect(work.env.OMB_THREAD_ID).toBe(h.threadId);
  expect(work.env.OMB_READ_ONLY_TURN).toBeUndefined();
  const owed = h.sent().filter(only);
  expect(owed).toHaveLength(1);
  expect(owed[0]!.split(h.text)).toHaveLength(2);
  expect(replies(await h.rows()).map(row => row.text)).toEqual([words]);
  answers("Checked.");
  await end(work);
  await done;
  expect(replies(await h.rows()).map(row => row.text)).toEqual([words, "Checked."]);
});

for (const when of ["waiting", "running"]) {
  const lines = when === "waiting" ? ["???", question] : ["???", question, "Was the bass louder too?"];
  it.each(lines)("answers both lines once while " + when + " for %s", async line => {
    const h = await duet(when === "running");
    if (when === "running") {
      const finish = await h.running();
      expect((await h.send(line === question ? h.text : line)).steered).toBe(true);
      await finish();
    } else {
      expect((await h.send(line, true)).queued).toBe(true);
      await h.finish(1);
    }
    const requests = h.sent().filter(only);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.split(h.text)).toHaveLength(2);
    if (when === "waiting" && line !== question) expect(requests[0]).toContain(line);
    expect(replies(await h.rows()).map(row => row.text)).toEqual([words]);
  });
}

it.each([false, true])("makes no further request after a quiet answer, failed %s", async failed => {
  const h = await duet(true);
  const finish = await h.running();
  writeFileSync(join(home, "answer.json"), JSON.stringify([
    { type: "result", subtype: failed ? "error_during_execution" : "success", is_error: failed, result: failed ? "Not available" : "", total_cost_usd: 0 },
  ]));
  await finish();
  expect(h.sent().filter(only)).toHaveLength(1);
  expect(replies(await h.rows())).toHaveLength(0);
});
