import { expect, it } from "vitest";

import { mailboxNoteText } from "../../server/mailbox";
import type { Message } from "../state/store-types";
import { groupActivityRuns } from "./activity-runs";
import { roomTranscriptRows } from "./room-transcript";
import { shownWorkers, workerAnchors } from "./worker-runs";
import { heldWorkerRuns } from "./worker-runs-held";

const session = "5d09c0d0-2844-43b0-982e-88305df70570";
const botId = "61902933-1c2d-4e5f-8a9b-0c1d2e3f4a5b";
const label = "BUILD | Claude | high";

function visibleHelpers(messages: Message[]) {
  // GroupView after a restart, when the terminal roster has loaded and the pane is gone.
  const workers = workerAnchors(shownWorkers(heldWorkerRuns(messages, undefined), new Set()), messages);
  const items = groupActivityRuns(messages, false, m => Boolean(workers.get(m.id)));
  const rows = roomTranscriptRows(items, { showToolCalls: false, workers });
  return items.flatMap((item, i) => {
    if (item.kind !== "message" || !rows[i]?.visible) return [];
    const worker = workers.get(item.message.id);
    return worker ? [[worker.run.sessionId, worker.run.nick, worker.state]] : [];
  });
}

const launch: Message = {
  id: "launch", at: 1, role: "bot", kind: "launch",
  text: `Launched ${label}\nLabel: ${label}\nWorking folder: C:\\repo\nSession: ${session}`,
};

function outcome(status: string): Message {
  return {
    id: "report", at: 2, role: "bot", kind: "note", workerSessionId: session, roomWorker: { botId },
    text: mailboxNoteText(session, "Alpha", botId, `${status} BUILD branch=x sha=y dirty=no`, label)!,
  };
}

it.each([["DONE", "done"], ["FAIL", "failed"]])("folds a saved 1.0.347 group launch into its %s report after the update", (status, final) => {
  const report = outcome(status);
  const expected = [[session, "BUILD", final]];
  expect(visibleHelpers([{ ...launch, from: { botId, name: "Alpha", color: "blue" } }, report])).toEqual(expected);
  expect(visibleHelpers([launch, report])).toEqual(expected);
  expect(heldWorkerRuns([report, launch], undefined)).toMatchObject([{ botId, state: final }]);
});

it("keeps owners separate when only the prefix matches or the session has conflicting owners", () => {
  const report = outcome("DONE");
  const other = { ...report, id: "other", roomWorker: { botId: "other" } };
  const owners = (messages: Message[]) => heldWorkerRuns(messages, undefined).map(run => run.botId);
  expect(owners([launch, { ...report, workerSessionId: session.slice(0, -1) + "1" }])).toEqual([null, botId]);
  expect(owners([launch, report, other])).toEqual([null, botId, "other"]);
  expect(owners([{ ...launch, from: { botId, name: "Alpha", color: "blue" } }, other])).toEqual([botId, "other"]);
});
