import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";

import { steadyNow } from "../shared/steady-time.ts";
import { listedRuns, shownWorkers, workerRuns } from "../src/lib/worker-runs.ts";
import { commitLaunchNote } from "./launch-note.ts";
import { requestCredentials } from "./phone-auth.ts";
import { Store } from "./store.ts";
import { terminalResumeResponse } from "./terminal-resume.ts";
import { takeEntered, terminalSendResponse } from "./terminal-snapshot.ts";

it("a phone follow-up submitted after a failure starts the next job just as a bot follow-up does", async () => {
  const store = new Store(() => ({ instanceId: "fixture", model: "m" }));
  const access = { url: "http://bridge.invalid", token: "test" };
  const label = "Review | Astra | high";
  for (const phone of [false, true]) {
    const { id, threadId } = store.createBot();
    const sessionId = randomUUID();
    const clicked = steadyNow() - 1500;
    const launch = store.appendMessage(threadId, { role: "bot", kind: "launch", at: clicked - 1000,
      text: `Launched ${label}\nLabel: ${label}\nSession: ${sessionId}` });
    const submittedAt = clicked + 1000;
    const snapshot = { sessionId, generation: 1, label, panes: [{ sessionId, label, main: false,
      workerRecorded: true, workerActivity: { state: "working", at: submittedAt + 1 } }] };
    const send = await terminalSendResponse(access, id, { sessionId, generation: 1, text: "Check the next file\n" }, async () => {
      store.appendMessage(threadId, { role: "bot", kind: "note", at: clicked + 500, workerSessionId: sessionId,
        text: `[pane ${sessionId.slice(0, 8)}] [${label}] from Ada (${id}): FAIL Review branch=x sha=y dirty=no` });
      return Response.json({ ...snapshot, submittedAt, untilEnter: 1000 });
    });
    expect(send.status).toBe(200);
    const read = async () => Response.json(snapshot);
    if (phone) {
      const response = await terminalResumeResponse({ store, access, credentials: requestCredentials(false, false, true, undefined) },
        id, { sessionId, afterMessageId: launch.id, submittedAgo: steadyNow() - clicked }, read);
      expect([200, 201]).toContain(response.status);
    } else {
      await commitLaunchNote({
        access, botId: id, threadId, submittedAt, activeLeaf: key => store.activeLeaf(key),
        appendMessage: (key, text, workerActivity, fields) => store.appendMessage(key, { role: "bot", kind: "launch", text, workerActivity, ...fields }),
      }, sessionId, true, read);
    }
    const live = new Set([sessionId]);
    const activity = new Map([[sessionId, { state: "working" as const, at: submittedAt + 1, recorded: true }]]);
    const runs = shownWorkers(workerRuns(store.activePath(threadId)), live, activity);
    expect({ phone, state: listedRuns(runs, live)[0]?.state }).toEqual({ phone, state: "working" });
  }
});

it.each([
  { report: "before Enter", at: 900, resumed: true },
  { report: "after Enter", at: 1100, resumed: false },
])("starts the next job only when the phone's line came after the report: $report", async ({ at, resumed }) => {
  const store = new Store(() => ({ instanceId: "fixture", model: "m" }));
  const access = { url: "http://bridge.invalid", token: "test" };
  const { id, threadId } = store.createBot();
  const sessionId = randomUUID();
  const clicked = steadyNow() - 1500;
  const launch = store.appendMessage(threadId, { role: "bot", kind: "launch", at: clicked - 1000, text: `Launched Review\nLabel: Review\nSession: ${sessionId}` });
  const snapshot = { sessionId, generation: 1, label: "Review", panes: [{ sessionId, label: "Review", main: false }] };
  await terminalSendResponse(access, id, { sessionId, generation: 1, text: "Check the next file\n" }, async () => {
    store.appendMessage(threadId, { role: "bot", kind: "note", at: clicked + at, workerSessionId: sessionId,
      text: `[pane ${sessionId.slice(0, 8)}] [Review] from Ada (${id}): FAIL Review branch=x sha=y dirty=no` });
    return Response.json({ ...snapshot, submittedAt: clicked + 1000, untilEnter: 1000 });
  });
  const answer = await terminalResumeResponse({ store, access, credentials: requestCredentials(false, false, true, undefined) },
    id, { sessionId, afterMessageId: launch.id, submittedAgo: steadyNow() - clicked }, async () => Response.json(snapshot));
  expect(answer.body).toMatchObject({ resumed });
});

it("leaves the Enter time of an older line behind, and gives each one once", async () => {
  const send = (text: string) => terminalSendResponse({ url: "http://bridge.invalid", token: "test" }, "bot", { sessionId: "pane", generation: 1, text }, async () => Response.json({ submittedAt: 5 }));
  const clicked = steadyNow();
  await send("next\n");
  expect(takeEntered("bot", "pane", clicked)).toBe(5);
  expect(takeEntered("bot", "pane", clicked)).toBeUndefined();
  await send("next\n");
  expect(takeEntered("bot", "pane", steadyNow() + 1)).toBeUndefined();
  await send("no line yet");
  expect(takeEntered("bot", "pane", clicked)).toBeUndefined();
});
