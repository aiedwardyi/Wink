import { describe, expect, it } from "vitest";

import type { Message } from "@/state/store";
import { byUrgency, latestPaneRun, listedRuns, listedSessionId, openPanes, parseWorkerLabel, rosterChip, shownState, shownWorkers, workerAnchors, workerProjection, workerProvider, workerRuns } from "./worker-runs";

const BOT = "61902933-1c2d-4e5f-8a9b-0c1d2e3f4a5b";
const PANE = "5d09c0d0-2844-43b0-982e-88305df70570";
const OTHER = "0f3c9a1e-1111-4222-8333-944455556666";

const launch = (id: string, at: number, label: string, session = PANE): Message => ({
  id, at, role: "bot", kind: "launch",
  text: `Launched ${label}\nLabel: ${label}\nWorking folder: C:\\repo\nSession: ${session}`,
});
const resume = (id: string, at: number, label: string, session = PANE): Message => ({
  id, at, role: "bot", kind: "launch",
  text: `Resumed ${label}\nLabel: ${label}\nWorking folder: C:\\repo\nSession: ${session}`,
});
const note = (id: string, at: number, text: string, label: string | null = "REL-CHAIN-166 | script", session = PANE): Message => ({
  id, at, role: "bot", kind: "note",
  text: `[pane ${session.slice(0, 8)}]${label ? ` [${label}]` : ""} from Wink (${BOT}): ${text}`,
});
const report = (status: string, nick: string, body = "") => `${status} ${nick} branch=x sha=y dirty=no${body ? `\n${body}` : ""}`;
const STALLED = "STALLED: no screen change for 2 min and no report. terminal_read its pane.";
const LIMIT = "LIMIT: Codex hit its usage limit (resets 5:49 AM). Its work so far stays in C:\\repo. Send \"continue\" after the reset, or move the job to another engine.";

it.each([["DONE", "done"], ["FAIL", "failed"], [null, "ended"]] as const)("settles once through redraw, exit and reload (%s)", (status, final) => {
  const label = "Check | Astra | high";
  const rows = [launch("launch", 1, label)];
  const read = (exited: boolean, cold = false) => {
    const runs = cold ? workerRuns([], workerProjection(rows)) : workerRuns(rows);
    const chip = rosterChip(runs, [{ sessionId: PANE, label, exited, changedAt: 90_000 }]);
    return listedRuns(chip.runs, chip.livePanes, chip.paneLabels, chip.endedPanes).map(row => row.state);
  };
  expect(read(false)).toEqual(["working"]);
  if (status) rows.push({ ...note("report", 2, report(status, "Check"), label), workerSessionId: PANE });
  expect.soft(read(!status)).toEqual([final]);
  if (status) rows.push({ ...note("late", 3, STALLED, label), workerSessionId: PANE });
  expect.soft(read(!status)).toEqual([final]);
  expect.soft(read(true)).toEqual([final]);
  expect.soft(read(true, true)).toEqual([final]);
  if (status) {
    rows.push(resume("resume", 4, label));
    expect(read(false)).toEqual(["working"]);
  }
});

describe("the newest word on whether a pane is open", () => {
  const label = "Check | Astra | high";
  const word = (message: Message, at: number, open: boolean): Message => ({ ...message, workerActivity: { state: open ? "working" : "ended", at, open } });
  const read = (rows: Message[], older?: Parameters<typeof workerRuns>[1]) => {
    const runs = workerRuns(rows, older);
    return { panes: [...openPanes(new Set([PANE]), runs)], states: shownWorkers(runs, new Set([PANE])).map(({ state }) => state) };
  };
  const closed = word(launch("start", 1, label), 10, false);

  it.each([["a resume from before it closed", word(resume("again", 2, label), 2, true)], ["a resume from before it closed that carries no word", resume("again", 2, label)]])("stays closed past %s", (_, row) => {
    expect(read([closed, row])).toEqual({ panes: [], states: ["ended"] });
  });

  it.each([["the same helper", word(resume("again", 12, label), 12, true)], ["the same helper, with no word yet", resume("again", 12, label)], ["another helper", word(launch("next", 12, "Next | Astra | high"), 12, true)]])("is open again once %s started in it", (_, row) => {
    for (const { panes, states } of [read([closed, row]), read([], workerProjection([closed, row]))]) {
      if (states.length) expect(states).toContain("working");
      expect(panes).toEqual([PANE]);
    }
  });

  it("is closed when it opened and closed in the same millisecond", () => {
    const rows = [word(launch("start", 5, label), 5, true), word(launch("next", 5, "Next | Astra | high"), 5, false)];
    expect(read(rows).panes).toEqual([]);
    expect(read(rows.toReversed()).panes).toEqual([]);
  });

  it("stays closed after a reload, with what it asked for", () => {
    const remote = (message: Message): Message => ({ ...message, remoteWorker: true });
    const ask = { ...remote(note("ask", 6, "PERMISSION: Review the request in the worker.", label)), workerPermission: "open" as const, workerSessionId: PANE };
    const rows = [remote(word(launch("start", 1, label), 1, true)), ask, remote(word(launch("next", 5, "Next | Astra | high"), 9, false)), remote(word(resume("late", 2, label), 2, true))];
    expect(workerProjection(rows)).toEqual([]);
    expect(read(rows, []).panes).toEqual([]);
  });

  it("keeps every open helper of an open pane across a reload", () => {
    const rows = [word(launch("start", 1, label), 1, true), word(launch("next", 5, "Next | Astra | high"), 5, true)];
    expect(workerProjection(rows).map(({ id }) => id)).toEqual(["start", "next"]);
  });
});

describe("rows of another PC", () => {
  const label = "Check | Astra | high";
  const away = (message: Message, fields: Partial<Message> = {}): Message => ({ ...message, ...(message.kind === "note" && { workerSessionId: PANE }), remoteWorker: true, ...fields });
  const states = (rows: Message[], older?: Message[]) => shownWorkers(workerRuns(rows, older), new Set()).map(({ state }) => state);
  const closed = { workerActivity: { state: "ended", at: 9, open: false } } as const;

  it("ends a row whose pane closed, whatever its last note said", () => {
    for (const last of [away(note("stall", 5, STALLED, label)), away(note("limit", 5, LIMIT, label)), away(note("ask", 5, "PERMISSION: Review the request in the worker.", label), { workerPermission: "open" })]) {
      expect.soft(states([away(launch("start", 1, label)), last]), last.id).toEqual(["waiting"]);
      expect.soft(states([away(launch("start", 1, label), closed), last]), last.id).toEqual(["ended"]);
      expect.soft(states([last], [away(launch("start", 1, label), closed)]), last.id).toEqual(["ended"]);
      expect.soft(states([away(launch("start", 1, label), closed), { ...last, at: 12 }]), `${last.id} after the close`).toEqual(["ended"]);
    }
  });

  it("names the PC a helper runs on, also from a note alone", () => {
    const pcs = (rows: Message[], older?: Message[]) => workerRuns(rows, older).map(({ pc }) => pc);
    const start = away(launch("start", 1, label), { workerPc: "Home PC" });
    const last = away(note("stall", 5, STALLED, label), { workerPc: "Home PC" });
    expect([pcs([start, last]), pcs([last]), pcs([last], [start])]).toEqual([["Home PC"], ["Home PC"], ["Home PC"]]);
    expect(pcs([start, last, away(resume("again", 6, label), { workerPc: "Work PC" })])).toEqual(["Work PC"]);
    expect(pcs([launch("start", 1, label)])).toEqual([undefined]);
  });

  it("shows a new request once a closed pane is open again", () => {
    const request = { ...away(note("ask", 7, "PERMISSION: Review the request in the worker.", label)), workerPermission: "open" as const, workerSessionId: PANE };
    const start = (id: string, at: number, open: boolean) => away(launch(id, at, label), { workerActivity: { state: open ? "working" : "ended", at, open } });
    expect(states([start("first", 1, false), start("again", 6, true), request])).toContain("waiting");
    expect(states([start("again", 6, true), request, start("first", 8, false)])).not.toContain("waiting");
  });

  it("does not call a helper waiting from a note alone, since the start line of an open pane is always at hand", () => {
    expect(states([away(note("stall", 5, STALLED, label))])).toEqual(["ended"]);
    expect(states([away(note("stall", 5, STALLED, label))], [away(launch("start", 1, label), { workerActivity: { state: "waiting", at: 6, open: true } })])).toEqual(["waiting"]);
  });
});

describe("Codex permission waits", () => {
  const label = "Check | Astra | high";
  const request = "PERMISSION: Review the request in the worker. Leave any required approval to the user. Never send keys to approve.";
  const ask = { ...note("ask", 2, request, label), workerPermission: "open" as const };
  const unlabelled = { ...note("ask", 2, request, null), workerPermission: "open" as const };
  const messages = [launch("start", 1, label), ask];

  const close = { ...note("back", 4, "PERMISSION CLOSED: The worker has moved on.", label), workerPermission: "closed" as const };

  it("distinguishes a Codex turn ending from an ordinary progress note", () => {
    const start = messages[0]!;
    const progress = { ...note("plain", 8, "**PASS** static review only", label), workerSessionId: PANE };
    const end = { ...progress, queuedReport: { sentAt: 5, turnEnded: true as const } };
    const state = (rows: Parameters<typeof workerRuns>[0]) => latestPaneRun(workerRuns(rows), PANE)?.state;
    expect(state([start, progress])).toBe("working");
    expect(state([start, { ...ask, workerSessionId: PANE }, end])).toBe("waiting");
    expect(state([start, { ...end, workerSessionId: OTHER }])).toBe("working");
    expect(state([start, { ...end, workerSessionMatch: "inferred" }])).toBe("working");
    expect(state([start, { ...end, workerSessionMatch: "ambiguous" }])).toBe("working");
    expect(state([start, { ...end, workerSessionId: PANE.slice(0, 8) + OTHER.slice(8) }])).toBe("working");
    expect(state([start, { ...end, text: note("stall", 8, STALLED, label).text }])).not.toBe("done");
    expect(state([start, ask, close, end])).toBe("done");
    expect(state([start, end, { ...ask, at: 7, workerSessionId: PANE }])).toBe("waiting");
    expect(state([start, resume("next", 6, label), end])).toBe("working");
    expect(state([start, { ...end, queuedReport: { ...end.queuedReport, historical: true } }])).toBe("working");
    expect(state([start, { ...end, text: note("fail", 8, report("FAIL", "Check"), label).text }])).toBe("failed");
    expect(latestPaneRun(workerRuns([], workerProjection([start, end])), PANE)?.state).toBe("done");
  });

  it.each(["Progress", report("DONE", "Earlier")])("clears a paged wait after %s without its launch", text => {
    const prior = note("prior", 1, text, null);
    const resumed = resume("resume", 3, label);
    for (const rows of [[prior, unlabelled], [messages[0]!, prior, unlabelled]]) {
      expect(latestPaneRun(workerRuns(rows, [unlabelled]), PANE)?.messageIds.at(-1)).toBe("ask");
      const runs = workerRuns([...rows, resumed], [unlabelled]);
      expect(runs.some(run => run.permission)).toBe(false);
      expect(latestPaneRun(runs, PANE)?.state).toBe("working");
    }
  });

  it("ranks a closed permission cycle by its opening relative to another job's report", () => {
    const done = note("done", 3, report("DONE", "Build"), label);
    for (const workerSessionId of [undefined, PANE]) {
      const finish = { ...done, workerSessionId };
      const opening = { ...ask, workerSessionId };
      const closed = { ...close, workerSessionId };
      const start = messages[0]!;
      expect(latestPaneRun(workerRuns([start, opening, finish, closed]), PANE)?.state).toBe("done");
      const later = { ...opening, at: 3 };
      const rows = [start, finish, later];
      expect(latestPaneRun(workerRuns(rows), PANE)?.state).toBe("waiting");
      expect(latestPaneRun(workerRuns([...rows, closed]), PANE)).toMatchObject({ nick: "Check", state: "working" });
    }
  });

  it("closes the right wait across a differently named report", () => {
    const done = note("done", 3, report("DONE", "Earlier"), null);
    const quiet = { ...close, quiet: true };
    const runs = workerRuns([...messages, done, quiet]);
    expect(runs.some(run => run.permission)).toBe(false);
    expect(runs.find(run => run.nick === "Earlier")?.state).toBe("done");
  });

  it("keeps ambiguous waits read-only across pages until each exact session closes", () => {
    const other = PANE.slice(0, 8) + "-other";
    const panes = [{ sessionId: PANE }, { sessionId: other }];
    const rows = [{ ...ask, workerSessionId: PANE }, { ...ask, id: "second", workerSessionId: other }, close];
    let older = structuredClone(workerProjection(rows));
    const check = (ids: string[]) => {
      const chip = rosterChip(workerRuns([], older), panes);
      expect(chip.permissionPanes.size).toBe(0);
      expect(listedRuns(chip.runs, chip.livePanes).filter(row => row.state === "waiting").map(row => row.run.messageIds[0])).toEqual(ids);
    };
    check(["ask", "second"]);
    const exact = { ...close, id: "first-close", at: 5, workerSessionId: PANE };
    const member = { ...exact, id: "member", from: { botId: "another", name: "Other", color: "blue" as const } };
    older = workerProjection([member, { ...close, id: "legacy" }], older);
    check(["ask", "second"]);
    older = workerProjection([exact], older);
    check(["second"]);
    older = workerProjection([{ ...exact, id: "second-close", workerSessionId: other }], older);
    check([]);
    const reopened = { ...ask, id: "again", at: 6, workerSessionId: PANE };
    expect(rosterChip(workerRuns([reopened], older), panes).permissionPanes).toEqual(new Set([PANE]));
  });

  it("keeps a real request over a queued completion sent before the request", () => {
    const wait = { ...ask, at: 5, workerSessionId: PANE };
    const done = { ...note("done", 8, report("DONE", "Earlier"), label), workerSessionId: PANE, queuedReport: { sentAt: 4 } };
    for (const runs of [workerRuns([wait, done]), workerRuns([], workerProjection([wait, done]))]) {
      expect(latestPaneRun(runs, PANE)).toMatchObject({ state: "waiting", permission: true });
    }
  });

  it.each(["request", "report"])("never promotes a session inferred for a %s into proof of completion", unscoped => {
    const wait = unscoped === "request" ? ask : { ...ask, workerSessionId: PANE };
    const result = note("result", 3, report("DONE", "Other"), label);
    const done = unscoped === "report" ? result : { ...result, workerSessionId: PANE };
    const rows = [messages[0]!, wait, done];
    const snapshot = structuredClone(workerProjection(rows));
    const cached = workerProjection([], snapshot);
    for (const runs of [workerRuns(rows), workerRuns([], snapshot), workerRuns([], cached)]) {
      expect.soft(rosterChip(runs, [{ sessionId: PANE }]).permissionPanes).toEqual(new Set([PANE]));
      expect.soft(latestPaneRun(runs, PANE)?.state).toBe("waiting");
    }
    expect(workerRuns([{ ...close, workerSessionId: PANE }], cached).some(run => run.permission)).toBe(false);
  });

  it.each([undefined, PANE])("closes an off-page request when only the close has a label (%s)", workerSessionId => {
    const prior = { ...unlabelled, workerSessionId };
    const done = note("done", 3, report("DONE", "Earlier"), null);
    const back = { ...close, workerSessionId: PANE, quiet: true };
    for (const rows of [[back], [done, back]]) {
      expect(workerRuns(rows, [prior]).some(run => run.permission)).toBe(false);
    }
  });

  it("matches a missing label to the resumed pane before and after paging in its launch", () => {
    const resumed = resume("resume", 3, label);
    for (const rows of [[resumed], [unlabelled, resumed], [messages[0]!, unlabelled, resumed]]) {
      const runs = workerRuns(rows, [unlabelled]);
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({ nick: "Check", provider: "codex", effort: "high", sessionId: PANE, state: "working" });
      expect(runs[0]?.messageIds.slice(-2)).toEqual(["ask", "resume"]);
      expect(runs[0]?.notes[0]?.note.label).toBeNull();
      expect(rosterChip(runs, [{ sessionId: PANE }]).permissionPanes.size).toBe(0);
    }
  });

  it("keeps a newer request and a same-time reopen over a late resume", () => {
    const resumed = resume("resume", 5, label);
    resumed.text += "\nSubmitted: 3";
    const reopened = { ...unlabelled, id: "again", at: 3 };
    const waiting = (rows: Message[]) => rosterChip(workerRuns(rows, [unlabelled]), [{ sessionId: PANE }]).permissionPanes.has(PANE);
    expect(waiting([reopened, resumed])).toBe(false);
    expect(waiting([resumed, reopened])).toBe(true);
    expect(waiting([{ ...reopened, at: 4 }, resumed])).toBe(true);
    expect(workerRuns([resumed], [{ ...unlabelled, at: 4 }]).find(run => run.permission)?.sessionId).toBeNull();
  });

  it("leaves other members, panes and named jobs waiting", () => {
    const member = { ...unlabelled, id: "member", from: { botId: "other", name: "Worker", color: "blue" as const } };
    const side = { ...note("side", 2, request, null, OTHER), workerPermission: "open" as const };
    const named = { ...note("named", 2, request, "Build"), workerPermission: "open" as const };
    const runs = workerRuns([resume("resume", 3, label)], [unlabelled, member, side, named]);
    expect(runs.filter(run => run.permission).map(run => run.messageIds)).toEqual([["member"], ["side"], ["named"]]);
    expect(runs.find(run => run.messageIds.includes("named"))?.nick).toBe("Build");
  });

  it.each([label, PANE.slice(0, 8)])("does not guess which session resumed an unlabelled wait with %s", name => {
    const collision = PANE.slice(0, 8) + "-other";
    const runs = workerRuns([resume("resume", 3, name), launch("other", 4, "Build", collision)], [unlabelled]);
    expect(runs.find(run => run.permission)).toMatchObject({ sessionId: null, messageIds: ["ask"] });
    expect(rosterChip(runs, [{ sessionId: PANE }, { sessionId: collision }]).permissionPanes.size).toBe(0);
  });

  it.each(["-other", ""])("keeps known sessions separate when both the prefix and name collide (%s)", suffix => {
    const collision = PANE.slice(0, 8) + suffix;
    const runs = workerRuns([
      messages[0]!, unlabelled, launch("other", 3, label, collision),
      { ...unlabelled, id: "second", at: 4 }, resume("resume", 5, label, collision),
    ]);
    expect(rosterChip(runs, [{ sessionId: PANE }, { sessionId: collision }]).permissionPanes).toEqual(new Set([PANE]));
    expect(latestPaneRun(runs, collision)?.messageIds).toEqual(["other", "second", "resume"]);
  });

  it("orders a resume and a permission at the same time by transcript position", () => {
    const resumed = resume("resumed", 3, label);
    resumed.text += "\nSubmitted: 2";
    for (const older of [[], [ask]]) {
      const open = workerRuns([resumed, ask], older);
      expect(open[0]).toMatchObject({ state: "waiting", permission: true });
      expect(rosterChip(open, [{ sessionId: PANE }]).permissionPanes).toEqual(new Set([PANE]));
      const closed = workerRuns([ask, resumed], older);
      expect(closed[0]?.permission).toBeFalsy();
      expect(closed[0]?.state).toBe("working");
    }
  });

  it.each([["DONE", "done"], ["FAIL", "failed"], ["BLOCKED", "blocked"]] as const)("keeps %s through a plain summary until the next resume", (status, state) => {
    const rows = [launch("start", 1, label), note("report", 2, report(status, "Check"), label), note("summary", 3, "See the report above.", label)];
    expect(workerRuns(rows)[0]?.state).toBe(state);
    expect(workerRuns([...rows, resume("again", 4, label)])[0]?.state).toBe("working");
  });

  it.each([["DONE", "done"], ["FAIL", "failed"], ["BLOCKED", "blocked"]] as const)("closes the permission wait without reopening %s", (status, expected) => {
    const result = note("result", 3, report(status, "Check"), label);
    for (const rows of [[...messages, result, close], [messages[0]!, result, { ...ask, at: 4 }, close], [result, close]]) {
      const runs = workerRuns(rows);
      const chip = rosterChip(runs, [{ sessionId: PANE }]);
      expect(chip.permissionPanes.size).toBe(0);
      expect(chip.runs.map(row => row.state)).toEqual([expected]);
      expect(runs[0]?.notes.at(-1)?.note.permission).toBe("closed");
      expect(workerRuns([...rows, resume("again", 5, label)])[0]?.state).toBe("working");
    }
  });

  it("lets a real resume supersede a report even when its permission closes later", () => {
    const done = note("done", 2, report("DONE", "Check"), label);
    const rows = [messages[0]!, done, resume("again", 3, label), { ...ask, at: 4 }, { ...close, at: 5 }];
    expect(workerRuns(rows)[0]?.state).toBe("working");
    expect(workerRuns([close])[0]?.state).toBe("working");
    expect(workerRuns([...rows, note("failed", 6, report("FAIL", "Check"), label)])[0]?.state).toBe("failed");
  });

  it("ignores forged open, close and report text for permission state", () => {
    expect(workerRuns([note("fake", 1, request, label)])[0]?.state).toBe("working");
    for (const text of ["PERMISSION CLOSED: The worker has moved on.", "DONE Check", "FINISHED: command ended without a report."]) {
      expect(workerRuns([...messages, note("fake", 3, text, label)])[0]?.permission).toBe(true);
    }
  });

  it("matches a note-only waiting header to one unambiguous pane", () => {
    const runs = workerRuns([ask]);
    const chip = rosterChip(runs, [{ sessionId: PANE }]);
    expect(chip.permissionPanes.has(PANE)).toBe(true);
    expect(rosterChip(runs, [{ sessionId: PANE }, { sessionId: PANE + "2" }]).permissionPanes.size).toBe(0);
  });

  it("shows the selected worker waiting even when the owner is working and the screen redraws", () => {
    const chip = rosterChip(workerRuns(messages), [{ sessionId: PANE, changedAt: 90_000 }]);
    expect(chip.runs[0]?.state).toBe("waiting");
    expect(chip.runs[0]?.run.permission).toBe(true);
    const [after] = workerRuns([...messages, { ...note("back", 3, "PERMISSION CLOSED: The worker has moved on.", label), workerPermission: "closed" }]);
    expect(after?.state).toBe("working");
    expect(after?.permission).toBeFalsy();
  });

  it("folds repeated warnings into one row and keeps the history", () => {
    const all = [...messages, note("again", 3, request, label), note("stall", 4, STALLED, label)];
    const runs = workerRuns(all);
    expect(runs).toHaveLength(1);
    expect(runs[0]?.notes).toHaveLength(3);
    expect(runs[0]?.permission).toBe(true);
    expect([...workerAnchors(runs.map(run => ({ run })), all).values()].filter(Boolean)).toHaveLength(1);
  });
});

describe("workerAnchors", () => {
  it("uses the same newest message in short and long mounted windows", () => {
    const messages = [launch("l1", 1, "A | Opus 5.5 | high"), note("n1", 2, STALLED, "A | Opus 5.5 | high")];
    const workers = workerRuns(messages).map((run) => ({ run }));
    for (const mounted of [messages, messages.slice(-1)]) {
      const at = workerAnchors(workers, mounted);
      expect([...at].filter(([, shown]) => shown).map(([id]) => id)).toEqual(["n1"]);
      expect(at.get("l1")).toBeNull();
    }
  });

  it("uses transcript order when a launch arrives after its note", () => {
    const messages = [note("n1", 1, STALLED, "A | Opus 5.5 | high"), launch("l1", 2, "A | Opus 5.5 | high")];
    const at = workerAnchors(workerRuns(messages).map((run) => ({ run })), messages);
    expect(at.get("l1")).toBeTruthy();
    expect(at.get("n1")).toBeNull();
  });
});

describe("workerRuns", () => {
  it("folds a launch and its report into one run", () => {
    const [run, ...rest] = workerRuns([
      launch("l1", 1, "WORKER-ROWS | Opus 5.5 | high"),
      note("n1", 2, report("DONE", "WORKER-ROWS", "All green."), "WORKER-ROWS | Opus 5.5 | high"),
    ]);
    expect(rest).toEqual([]);
    expect(run).toMatchObject({ nick: "WORKER-ROWS", model: "Opus 5.5", provider: "claudeAgent", state: "done", sessionId: PANE, pane8: "5d09c0d0", folder: "C:\\repo", messageIds: ["l1", "n1"] });
    expect(run!.notes.map((n) => n.note.body)).toEqual(["All green."]);
  });

  it("starts a worker on launch", () => {
    expect(workerRuns([launch("l1", 1, "A | Sonnet 5.5 | low")])[0]!.state).toBe("working");
  });

  it.each(["DONE", "FAIL"])("keeps %s when the session's launch note arrives after its report", (status) => {
    const run = workerRuns([
      note("n1", 1, report(status, "A", "fast script report"), "A | script"),
      launch("l1", 2, "A | script"),
    ])[0]!;
    expect(run.state).toBe(status === "DONE" ? "done" : "failed");
    expect(run.messageIds).toEqual(["l1", "n1"]);
    expect(run.notes[0]!.note.body).toBe("fast script report");
  });

  it("splits two jobs from one script pane by nickname", () => {
    const runs = workerRuns([
      launch("l1", 1, "REL-CHAIN-166 | script"),
      note("n1", 2, report("DONE", "REL-CHAIN-166")),
      note("n2", 3, report("FAIL", "POST-166", "upload broke")),
    ]);
    expect(runs.map((r) => [r.nick, r.state, r.messageIds])).toEqual([
      ["REL-CHAIN-166", "done", ["l1", "n1"]],
      ["POST-166", "failed", ["n2"]],
    ]);
    expect(runs.map((r) => r.provider)).toEqual(["script", "script"]);
  });

  it("starts a new run when a nickname relaunches in a new pane", () => {
    const runs = workerRuns([
      launch("l1", 1, "A | Opus 5.5 | high"),
      note("n1", 2, report("DONE", "A"), "A | Opus 5.5 | high"),
      launch("l2", 3, "A | Opus 5.5 | high", OTHER),
    ]);
    expect(runs).toHaveLength(2);
    expect(runs[0]).toMatchObject({ state: "done", messageIds: ["l1", "n1"] });
    expect(runs[1]).toMatchObject({ state: "working", sessionId: OTHER, messageIds: ["l2"] });
  });

  it("gives a restart note its own Wink row instead of its first pane's", () => {
    const restarted = `RESTARTED: Wink restarted, so these panes you spawned closed mid-run:\n- A | Opus 5.5 | high [pane ${PANE.slice(0, 8)}] in C:\\repo, spawned 2026-10-14T00:12:00.000Z\nEdits in their folders are still there. Spawn a FRESH worker to continue, or tell the user.`;
    const runs = workerRuns([launch("l1", 1, "A | Opus 5.5 | high"), note("n1", 2, restarted, null)]);
    expect(runs.map((run) => [run.nick, run.messageIds])).toEqual([["A", ["l1"]], ["Wink", ["n1"]]]);
    expect(shownState(runs[1]!, new Set())).toBe("ended");
  });

  it("does not infer progress from a pane kept through a restart", () => {
    const kept = `KEPT RUNNING: A | Opus 5.5 | high [pane ${PANE.slice(0, 8)}] (claude) still working; B [pane ${OTHER.slice(0, 8)}] (script) still running.`;
    const runs = workerRuns([launch("l1", 1, "A | Opus 5.5 | high"), note("n1", 2, kept, null)]);
    expect(runs.map((run) => [run.nick, run.state, run.messageIds])).toEqual([["A", "working", ["l1", "n1"]]]);
    expect(shownState(runs[0]!, new Set([PANE]))).toBe("working");
  });

  it("lets DONE replace a stalled note", () => {
    const runs = workerRuns([
      launch("l1", 1, "A | GPT-6 Astra | high"),
      note("n1", 2, STALLED, "A | GPT-6 Astra | high"),
      note("n2", 3, report("DONE", "A"), "A | GPT-6 Astra | high"),
    ]);
    expect(runs[0]).toMatchObject({ state: "done", provider: "codex" });
  });

  it("shows a screen alert as waiting without an approval request", () => {
    const label = "A | Gemini 3.8 | high";
    for (const text of [STALLED, LIMIT, "WAITING: this worker is stuck on an on-screen prompt (permission check)."]) {
      const run = workerRuns([launch("l1", 1, label), note("n1", 2, text, label)])[0]!;
      expect(run.state).toBe("waiting");
      expect(run.permission).toBeUndefined();
    }
  });

  it("orders notes by time, not transcript position", () => {
    const label = "A | Grok 4.7 | high";
    const run = workerRuns([
      note("n2", 3, report("DONE", "A"), label),
      launch("l1", 1, label),
      note("n1", 2, STALLED, label),
    ])[0]!;
    expect(run.state).toBe("done");
    expect(run.messageIds[0]).toBe("l1");
    expect(run.notes.map((n) => n.id)).toEqual(["n1", "n2"]);
  });

  it("makes a run from a note whose launch is not loaded", () => {
    const run = workerRuns([note("n1", 5, report("BLOCKED", "OLD-JOB"), "OLD-JOB | Muse 1.3 | high")])[0]!;
    expect(run).toMatchObject({ nick: "OLD-JOB", model: "Muse 1.3", provider: "museAgent", state: "blocked", at: 5, sessionId: null, messageIds: ["n1"] });
  });

  it("files a nickless note under the newest run in its pane", () => {
    const runs = workerRuns([
      launch("l1", 1, "REL-CHAIN-166 | script"),
      note("n1", 2, report("DONE", "REL-CHAIN-166")),
      note("n2", 3, report("BLOCKED", "POST-166")),
      note("n3", 4, STALLED),
    ]);
    expect(runs.map((r) => [r.nick, r.state])).toEqual([["REL-CHAIN-166", "done"], ["POST-166", "blocked"]]);
    expect(runs[1]!.messageIds).toEqual(["n2", "n3"]);
  });

  it("survives a malformed label", () => {
    const runs = workerRuns([
      launch("l1", 1, "pane", OTHER),
      launch("l2", 2, " | | ", "77777777-0000"),
      { id: "l3", at: 3, role: "bot", kind: "launch", text: "Launched X" },
      note("n1", 4, "halfway", null),
    ]);
    expect(runs.map((r) => [r.nick, r.model, r.provider, r.state])).toEqual([
      ["pane", null, null, "working"],
      ["77777777", null, null, "working"],
      ["X", null, null, "working"],
      ["5d09c0d0", null, null, "working"],
    ]);
  });

  it("a follow-up after done or failed is working until the next report", () => {
    const resume = (id: string, at: number): Message => ({
      id, at, role: "bot", kind: "launch",
      text: `Resumed A | Opus 5.5 | high\nLabel: A | Opus 5.5 | high\nWorking folder: C:\\repo\nSession: ${PANE}`,
    });
    const done = note("n1", 2, report("DONE", "A"), "A | Opus 5.5 | high");
    const again = note("n2", 4, report("DONE", "A", "still done"), "A | Opus 5.5 | high");
    const working = workerRuns([launch("l1", 1, "A | Opus 5.5 | high"), done, resume("r1", 3)]);
    expect(working).toHaveLength(1);
    expect(working[0]).toMatchObject({ state: "working", messageIds: ["l1", "n1", "r1"] });
    expect(working[0]!.notes.map((n) => n.id)).toEqual(["n1"]);
    const settled = workerRuns([launch("l1", 1, "A | Opus 5.5 | high"), done, resume("r1", 3), again]);
    expect(settled).toHaveLength(1);
    expect(settled[0]).toMatchObject({ state: "done", messageIds: ["l1", "n1", "r1", "n2"] });
    const failed = workerRuns([
      launch("l1", 1, "A | Opus 5.5 | high"),
      note("n1", 2, report("FAIL", "A"), "A | Opus 5.5 | high"),
      resume("r1", 3),
    ]);
    expect(failed[0]!.state).toBe("working");
  });

  it("starts a run from a resume whose launch is not loaded, anchored at the resume", () => {
    const resume = (id: string, at: number, session = PANE): Message => ({
      id, at, role: "bot", kind: "launch",
      text: `Resumed A | Opus 5.5 | high\nLabel: A | Opus 5.5 | high\nWorking folder: C:\\repo\nSession: ${session}`,
    });
    const alone = workerRuns([resume("r1", 5)])[0]!;
    expect(alone).toMatchObject({ nick: "A", model: "Opus 5.5", state: "working", sessionId: PANE, messageIds: ["r1"] });

    const done = note("n1", 2, report("DONE", "A"), "A | Opus 5.5 | high");
    const followed = resume("r1", 3);
    const loaded = workerRuns([launch("l1", 1, "A | Opus 5.5 | high"), done, followed])[0]!;
    const withLaunch = workerAnchors([{ run: loaded }], [launch("l1", 1, "A | Opus 5.5 | high"), done, followed]);
    expect(withLaunch.get("l1")).toBeNull();
    expect(withLaunch.get("r1")?.run.id).toBe(loaded.id);

    const paged = workerRuns([done, followed])[0]!;
    expect(workerRuns([done, followed])).toHaveLength(1);
    const withoutLaunch = workerAnchors([{ run: paged }], [done, followed]);
    expect(withoutLaunch.get("n1")).toBeNull();
    expect(withoutLaunch.get("r1")?.run.id).toBe(paged.id);
    expect(paged.messageIds).toEqual(["n1", "r1"]);
  });

  it("settles a resumed run when its pane reports under another nickname", () => {
    const label = "GP-1 | Opus 5.5 | high";
    const messages = [
      launch("l1", 1, label),
      note("n1", 2, report("DONE", "GP-1"), label),
      resume("r1", 3, label),
      note("n2", 4, report("DONE", "GP-1B"), label),
    ];
    const runs = workerRuns(messages);
    expect(runs.map((r) => [r.nick, r.state, r.messageIds])).toEqual([
      ["GP-1", "done", ["l1", "n1", "r1"]],
      ["GP-1B", "done", ["n2"]],
    ]);
    const anchors = workerAnchors(runs.map((run) => ({ run })), messages);
    expect(anchors.get("l1")).toBeNull();
    expect(anchors.get("r1")?.run.id).toBe(runs[0]!.id);
  });

  it("omits a resume-only run after its pane reports under another nickname", () => {
    const label = "GP-1 | Opus 5.5 | high";
    const runs = workerRuns([
      resume("r1", 1, label),
      note("n1", 2, report("DONE", "GP-1B"), label),
    ]);
    expect(runs.map((r) => [r.nick, r.state, r.messageIds])).toEqual([
      ["GP-1B", "done", ["n1"]],
    ]);
  });

  it("only settles a resumed run on a report from its own pane", () => {
    const label = "GP-1 | Opus 5.5 | high";
    const messages = [
      launch("l1", 1, label),
      note("n1", 2, report("DONE", "GP-1"), label),
      resume("r1", 3, label),
      note("n2", 4, report("DONE", "GP-1B"), label, OTHER),
    ];
    expect(workerRuns(messages).map((r) => [r.nick, r.state])).toEqual([
      ["GP-1", "working"], ["GP-1B", "done"],
    ]);
    const settled = workerRuns([...messages, note("n3", 5, report("DONE", "GP-1C"), label)]);
    expect(settled[0]).toMatchObject({ nick: "GP-1", state: "done", messageIds: ["l1", "n1", "r1"] });
  });

  it("stays done when a plain launch repeats after the report", () => {
    const runs = workerRuns([
      launch("l1", 1, "A | Opus 5.5 | high"),
      note("n1", 2, report("DONE", "A"), "A | Opus 5.5 | high"),
      launch("l2", 3, "A | Opus 5.5 | high"),
    ]);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ state: "done", messageIds: ["l1", "l2", "n1"] });
  });

  it("ignores notes without a pane and other messages", () => {
    expect(workerRuns([
      { id: "t", at: 1, role: "bot", kind: "text", text: "hi" },
      { id: "n", at: 2, role: "bot", kind: "note", text: "Synced from Work PC" },
    ])).toEqual([]);
  });

  it("keeps runs from two room members apart", () => {
    const from = (botId: string) => ({ botId, name: botId, color: "blue" as const });
    const runs = workerRuns([
      { ...launch("l1", 1, "A | Opus 5.5 | high"), from: from("b1") },
      { ...launch("l2", 2, "A | Opus 5.5 | high"), from: from("b2") },
      { ...note("n1", 3, report("DONE", "A"), "A | Opus 5.5 | high"), from: from("b2") },
    ]);
    expect(runs.map((r) => [r.botId, r.state])).toEqual([["b1", "working"], ["b2", "done"]]);
  });
});

describe("parseWorkerLabel", () => {
  it("splits nickname and model", () => {
    expect(parseWorkerLabel("NICK | Fable 5.1 | high")).toEqual({ nick: "NICK", model: "Fable 5.1", effort: "high" });
    expect(parseWorkerLabel("NICK")).toEqual({ nick: "NICK", model: null, effort: null });
    expect(parseWorkerLabel(null)).toEqual({ nick: null, model: null, effort: null });
  });

  it.each([
    ["SETTINGS-LIST | Muse 1.3 | max", "max"],
    ["A | Opus 5.5 | high", "high"],
    ["A | Opus 5.5 | HIGH", "high"],
    ["A | Opus 5.5 | Max", "max"],
    ["A | Opus 5.5 | minimal", "minimal"],
    ["A | Opus 5.5 | low", "low"],
    ["A | Opus 5.5 | medium", "medium"],
    ["A | Opus 5.5 | Extra High", "xhigh"],
    ["A | Opus 5.5 | extra-high", "xhigh"],
    ["A | Opus 5.5 | x-high", "xhigh"],
    ["DUO-FIX | opus-5.5 | high API", "high"],
    ["A | Opus 5.5 | x-high API", "xhigh"],
    ["A | Opus 5.5 | Extra High API", "xhigh"],
    ["A | GPT-6.3 Astra | Ultra", "max"],
    ["A | GPT-6.3 Astra | Persistent", "max"],
  ])("reads the effort of %s as %s", (label, effort) => {
    expect(parseWorkerLabel(label).effort).toBe(effort);
  });

  it.each([
    "LANE-189A | script | -",
    "A | Opus 5.5 | ",
    "A | Opus 5.5",
    "A | Opus 5.5 | turbo",
    "A | Opus 5.5 | highest",
    "NICK",
  ])("reads no effort from %s", (label) => {
    expect(parseWorkerLabel(label).effort).toBeNull();
  });
});

describe("workerProvider", () => {
  it.each([
    ["Meta Muse Ember", "museAgent"], ["Muse Ember", "museAgent"], ["muse-ember-1.0", "museAgent"], ["Ember", "museAgent"],
    ["Sonnet 5.5", "claudeAgent"], ["Opus 5.5", "claudeAgent"], ["Fable 5.1", "claudeAgent"],
    ["Opus5.5", "claudeAgent"], ["opus-5-5", "claudeAgent"], ["Sonnet5.5", "claudeAgent"], ["Haiku5", "claudeAgent"],
    ["GPT6.1", "codex"], ["gpt-6.1-sol", "codex"], ["Grok4.7", "grokAgent"], ["Gemini4", "geminiAgent"],
    ["GPT-6 Astra", "codex"], ["GPT-6.1 Sol", "codex"], ["Astra", "codex"], ["Sol", "codex"], ["Terra", "codex"], ["Luna", "codex"],
    ["Muse 1.3", "museAgent"], ["Argon", "geminiAgent"], ["Flash 3.8", "geminiAgent"], ["gemini-4-argon-high", "geminiAgent"], ["Hydrogen", "geminiAgent"], ["Helium", "geminiAgent"], ["gemini-helium-high", "geminiAgent"], ["Carbon", "geminiAgent"], ["Neon", "geminiAgent"],
    ["Grok 4.7", "grokAgent"], ["Gemini 3.8", "geminiAgent"], ["script", "script"], ["Mystery 2", null],
    ["Jennova", "glimmerAgent"], ["Jennova 0.1", "glimmerAgent"], ["Muse Glimmer 1.5", "glimmerAgent"], ["Glimmer 1.5", "glimmerAgent"], ["glimmer-1.5", "glimmerAgent"], ["glimmering", null],
    ["solid", null], ["metadata", null], ["lunar", null], ["opuslike", null], ["megagpt6", null], ["geminiature", null],
    ["argonaut", null], ["flashy", null], ["hydrogenated", null], ["heliumlike", null], ["carbonara", null], ["neonatal", null],
    ["embers", null], ["remember", null],
  ])("maps %s to %s", (model, provider) => {
    expect(workerProvider(model)).toBe(provider);
  });
});

describe("shownState", () => {
  const [run] = workerRuns([launch("l1", 1, "A | Opus 5.5 | high")]);
  it("ends a working run only once its pane closes", () => {
    expect(shownState(run!, null)).toBe("working");
    expect(shownState(run!, new Set([PANE]))).toBe("working");
    expect(shownState(run!, new Set())).toBe("ended");
  });

  it("matches a note-only run by pane prefix and never ends a final report", () => {
    const [orphan] = workerRuns([note("n1", 1, STALLED)]);
    expect(shownState(orphan!, new Set([PANE]))).toBe("waiting");
    expect(shownState(orphan!, new Set())).toBe("ended");
    const [done] = workerRuns([note("n1", 1, report("DONE", "A"))]);
    expect(shownState(done!, new Set())).toBe("done");
  });

  const label = "A | Opus 5.5 | high";
  const listed = (messages: Message[], changedAt: number) => {
    const live = new Set([PANE]);
    const chip = rosterChip(workerRuns(messages), [{ sessionId: PANE, changedAt }]);
    return listedRuns(chip.runs, live).map((shown) => shown.state);
  };

  it("ignores screen movement after a stall, limit or prompt", () => {
    for (const text of [STALLED, LIMIT, "WAITING: this worker is stuck on an on-screen prompt (permission check)."]) {
      const messages = [launch("l1", 1_000, label), note("n1", 200_000, text, label)];
      expect(listed(messages, 1_000)).toEqual(["waiting"]);
      expect(listed(messages, 300_000)).toEqual(["waiting"]);
    }
  });

  it("keeps the screen change that raised a prompt note from reading as the pane moving on", () => {
    const messages = [launch("l1", 1_000, label), note("n1", 200_000, "WAITING: this worker is stuck on an on-screen prompt (permission check).", label)];
    expect(listed(messages, 210_000)).toEqual(["waiting"]);
  });

  it("keeps a BLOCKED report final whatever its pane's screen does", () => {
    expect(listed([launch("l1", 1_000, label), note("n1", 200_000, report("BLOCKED", "A", "Which skin?"), label)], 300_000)).toEqual(["blocked"]);
  });

  it("leaves done runs as they are when their pane's screen moves", () => {
    expect(listed([launch("l1", 1_000, label), note("n1", 200_000, report("DONE", "A"), label)], 300_000)).toEqual(["done"]);
  });

  it("keeps failures after a screen change", () => {
    const failed = note("n1", 200_000, report("FAIL", "A"), label);
    for (const messages of [[failed], [launch("l1", 1_000, label), failed]]) {
      expect(listed(messages, 300_000)).toEqual(["failed"]);
    }
  });

  it("keeps a quiet live pane failed, across later changes", () => {
    const messages = [launch("l1", 1_000, label), note("n1", 200_000, report("FAIL", "A"), label)];
    for (const changedAt of [1_000, 200_000, 210_000, 230_000]) {
      expect(listed(messages, changedAt)).toEqual(["failed"]);
    }
    expect(shownState(workerRuns(messages)[0]!, new Set([PANE]))).toBe("failed");
  });

  it("keeps a failed report when its pane is closed or its liveness is unknown", () => {
    const [failed] = workerRuns([launch("l1", 1_000, label), note("n1", 200_000, report("FAIL", "A"), label)]);
    expect(shownState(failed!, new Set())).toBe("failed");
    expect(shownState(failed!, null)).toBe("failed");
  });

  it.each([["DONE", "done"], ["FAIL", "failed"], ["BLOCKED", "blocked"]] as const)("lets a newer %s report replace a failed run that moved on", (status, state) => {
    const messages = [launch("l1", 1_000, label), note("n1", 200_000, report("FAIL", "A"), label)];
    expect(listed([...messages, note("n2", 400_000, report(status, "A"), label)], 300_000)).toEqual([state]);
  });

  it("does not infer progress between repeated stalls", () => {
    const resumed = [launch("l1", 1_000, label), note("n1", 200_000, STALLED, label)];
    expect(listed(resumed, 450_000)).toEqual(["waiting"]);
    expect(listed([...resumed, note("n2", 600_000, STALLED, label)], 450_000)).toEqual(["waiting"]);
  });
});

describe("byUrgency", () => {
  it("puts waiting, failed, working, done, then launch order", () => {
    const runs = workerRuns([
      launch("a", 1, "A | Opus 5.5 | high", "aaaaaaaa"),
      launch("b", 2, "B | Opus 5.5 | high", "bbbbbbbb"),
      note("bn", 3, report("DONE", "B"), "B | Opus 5.5 | high", "bbbbbbbb"),
      launch("c", 4, "C | Opus 5.5 | high", "cccccccc"),
      note("cn", 5, report("FAIL", "C"), "C | Opus 5.5 | high", "cccccccc"),
      launch("d", 6, "D | Opus 5.5 | high", "dddddddd"),
      { ...note("dn", 7, "PERMISSION: Review", "D | Opus 5.5 | high", "dddddddd"), workerPermission: "open" },
      launch("e", 8, "E | Opus 5.5 | high", "eeeeeeee"),
    ]);
    const sorted = runs.map((run) => ({ run, state: shownState(run, null) })).sort(byUrgency);
    expect(sorted.map((r) => r.run.nick)).toEqual(["D", "C", "A", "E", "B"]);
  });

  it("lists AI workers before scripts in the same state, oldest first within each kind", () => {
    const runs = workerRuns([
      launch("s1", 1, "S1 | script", "11111111"),
      launch("b", 2, "B | Grok 4.7 | high", "22222222"),
      launch("c", 3, "C | Grok 4.7 | high", "33333333"),
      launch("s2", 4, "S2 | script", "44444444"),
    ]);
    const sorted = runs.map((run) => ({ run, state: shownState(run, null) })).sort(byUrgency);
    expect(sorted.map((r) => r.run.nick)).toEqual(["B", "C", "S1", "S2"]);
  });

  it("keeps a waiting script before working AI workers, AI before script within working", () => {
    const runs = workerRuns([
      launch("ws", 1, "WS | script", "11111111"),
      launch("wa", 2, "WA | Grok 4.7 | high", "22222222"),
      launch("ts", 3, "TS | script", "33333333"),
      { ...note("tn", 4, "PERMISSION: Review", "TS | script", "33333333"), workerPermission: "open" },
    ]);
    const sorted = runs.map((run) => ({ run, state: shownState(run, null) })).sort(byUrgency);
    expect(sorted.map((r) => r.run.nick)).toEqual(["TS", "WA", "WS"]);
  });
});

describe("rosterChip", () => {
  it("keeps exited panes listable as ended and reads liveness from the rest", () => {
    const runs = workerRuns([launch("a", 1, "WORK | Opus 5.5 | high", "aaaaaaaa-1"), launch("b", 2, "GONE | Opus 5.5 | high", "bbbbbbbb-1")]);
    const chip = rosterChip(runs, [
      { sessionId: "aaaaaaaa-1", label: "WORK | Opus 5.5 | high" },
      { sessionId: "bbbbbbbb-1", label: null, exited: true },
    ]);
    expect([...chip.livePanes]).toEqual(["aaaaaaaa-1", "bbbbbbbb-1"]);
    expect([...chip.endedPanes]).toEqual(["bbbbbbbb-1"]);
    expect([...chip.paneLabels]).toEqual([["aaaaaaaa-1", { label: "WORK | Opus 5.5 | high" }]]);
    expect(chip.runs.map((shown) => shown.state)).toEqual(["working", "ended"]);
  });

  const stamped = (id: string, at: number, open: boolean, label = "WORK | Opus 5.5 | high"): Message => ({ ...launch(id, at, label), workerActivity: { state: open ? "working" : "ended", at, open } });

  it("drops a closed helper from the terminal's list before the pane list does, not one whose last screen can open", () => {
    const panes = (exited: boolean) => [{ sessionId: PANE, label: "WORK | Opus 5.5 | high", exited }];
    const runs = workerRuns([stamped("a", 1, false)]);
    expect([...rosterChip(runs, panes(false)).livePanes]).toEqual([]);
    expect([...rosterChip(runs, panes(true)).livePanes]).toEqual([PANE]);
    expect([...rosterChip(workerRuns([stamped("a", 1, false), stamped("again", 2, true)]), panes(false)).livePanes]).toEqual([PANE]);
  });

  it("reads a pane as closed past a second job without a stamp and a row that knows only the short id", () => {
    const closed = stamped("a", 1, false);
    const second = launch("b", 2, "NEXT | Opus 5.5 | high");
    expect([...openPanes(new Set([PANE, OTHER]), workerRuns([closed, second]))]).toEqual([OTHER]);
    expect([...openPanes(new Set([PANE, OTHER]), workerRuns([closed]).map((run) => ({ ...run, sessionId: null })))]).toEqual([OTHER]);
    expect([...openPanes(new Set([PANE]), workerRuns([closed, stamped("again", 3, true, "NEXT | Opus 5.5 | high")]))]).toEqual([PANE]);
  });

  it("reads a pane as closed when an older line of it still says open", () => {
    const [older] = workerRuns([stamped("a", 1, true)]);
    const [newer] = workerRuns([stamped("b", 2, false, "NEXT | Opus 5.5 | high")]);
    for (const runs of [[older!, newer!], [newer!, older!]]) expect([...openPanes(new Set([PANE, OTHER]), runs)]).toEqual([OTHER]);
  });
});

describe("listedRuns", () => {
  const runs = () => workerRuns([
    launch("a", 1, "WORK | Opus 5.5 | high", "aaaaaaaa-1"),
    launch("b", 2, "WAIT | Opus 5.5 | high", "bbbbbbbb-1"),
    { ...note("bn", 3, "PERMISSION: Review", "WAIT | Opus 5.5 | high", "bbbbbbbb-1"), workerPermission: "open" },
    launch("c", 4, "COPY | Opus 5.5 | high", "cccccccc-1"),
    note("cn", 5, report("DONE", "COPY"), "COPY | Opus 5.5 | high", "cccccccc-1"),
    launch("d", 6, "SHIP | Opus 5.5 | high", "dddddddd-1"),
    note("dn", 7, report("FAIL", "SHIP"), "SHIP | Opus 5.5 | high", "dddddddd-1"),
  ]).map((run) => ({ run, state: shownState(run, null) }));

  it("keeps every live pane, including a done one, and drops a closed working pane", () => {
    const listed = listedRuns(runs(), new Set(["bbbbbbbb-1", "cccccccc-1", "dddddddd-1"]));
    expect(listed.map((shown) => shown.run.nick)).toEqual(["WAIT", "SHIP", "COPY"]);
  });

  it("lists ended panes last as ended, placeholders included", () => {
    const listed = listedRuns(runs(), new Set(["aaaaaaaa-1", "cccccccc-1", "eeeeeeee-1"]), new Map([["eeeeeeee-1", { label: "CI-WAIT | script" }]]), new Set(["cccccccc-1", "eeeeeeee-1"]));
    expect(listed.map((shown) => [shown.run.nick, shown.state])).toEqual([["WORK", "working"], ["COPY", "done"]]);
    expect(listed.some(({ run }) => run.provider === "script")).toBe(false);
  });

  it("falls back to working and waiting when liveness is unknown", () => {
    const listed = listedRuns(runs(), null);
    expect(listed.map((shown) => shown.run.nick)).toEqual(["WAIT", "WORK"]);
  });

  it("lists a renamed pane once under its newest report nickname", () => {
    const runs = workerRuns([
      launch("l1", 1, "GO-GOOGLE | GPT-6.1 Sol | high"),
      note("n1", 2, report("BLOCKED", "CHAIN-GP2"), "GO-GOOGLE | GPT-6.1 Sol | high"),
    ]).map((run) => ({ run, state: run.state }));
    expect(listedRuns(runs, new Set([PANE])).map((shown) => shown.run.nick)).toEqual(["CHAIN-GP2"]);
    expect(listedRuns(runs, null).map((shown) => shown.run.nick)).toEqual([]);
  });

  it.each(["launch", "resume", "note"])("keeps the run with the newest %s event when a pane is reused", (kind) => {
    const label = "A | Opus 5.5 | high";
    const latest = kind === "launch" ? launch("a2", 5, label) : kind === "resume" ? resume("a2", 5, label) : note("a2", 5, report("DONE", "A"), label);
    const runs = workerRuns([
      launch("a1", 1, label),
      note("an", 2, report("DONE", "A"), label),
      launch("b1", 3, "B | Opus 5.5 | high"),
      note("bn", 4, report("BLOCKED", "B"), "B | Opus 5.5 | high"),
      latest,
      launch("side", 6, "SIDE | Opus 5.5 | high", OTHER),
    ]).map((run) => ({ run, state: run.state }));
    const listed = listedRuns(runs, new Set([PANE, OTHER]));
    expect(listed).toHaveLength(2);
    expect(listed.find((shown) => shown.run.sessionId === PANE)?.run.nick).toBe("A");
    expect(listed.find((shown) => shown.run.sessionId === OTHER)).toBe(runs.find((shown) => shown.run.sessionId === OTHER));
    expect(listed.find((shown) => shown.run.nick === "A")?.run.at).toBe(1);
  });

  it("uses event time when notes from a reused pane arrive out of order", () => {
    const runs = workerRuns([
      launch("a1", 1, "A | script"),
      launch("b1", 2, "B | script"),
      note("an", 4, report("DONE", "A"), "A | script"),
      note("bn", 3, report("BLOCKED", "B"), "B | script"),
    ]).map((run) => ({ run, state: run.state }));
    expect(listedRuns(runs, new Set([PANE]))).toEqual([]);
    expect(listedRuns(runs.map(({ run, state }) => ({ run: { ...run, script: false }, state })), new Set([PANE])).map(shown => shown.run.nick)).toEqual(["A"]);
  });

  it("uses transcript order for equal-time events from a reused pane", () => {
    const runs = workerRuns([
      launch("a1", 1, "A | script"),
      launch("b1", 2, "B | script"),
      note("bn", 3, report("BLOCKED", "B"), "B | script"),
      note("an", 3, report("DONE", "A"), "A | script"),
    ]).map((run) => ({ run, state: run.state }));
    expect(listedRuns(runs, new Set([PANE]))).toEqual([]);
    expect(listedRuns(runs.map(({ run, state }) => ({ run: { ...run, script: false }, state })), new Set([PANE])).map(shown => shown.run.nick)).toEqual(["A"]);
  });

  it("only confirms a launch session after pane liveness loads", () => {
    const run = workerRuns([launch("l1", 1, "A | Opus 5.5 | high")])[0]!;
    expect(listedSessionId(run, null)).toBeNull();
    expect(listedRuns([{ run, state: run.state }], null)).toHaveLength(1);
    expect(listedSessionId(run, new Set([PANE]))).toBe(PANE);
    expect(listedSessionId(run, new Set([OTHER]))).toBeNull();
  });

  it("lists a note-only run when one live pane starts with its pane id", () => {
    const run = workerRuns([note("n1", 5, report("BLOCKED", "OLD-JOB"), "OLD-JOB | Opus 5.5 | high", "5d09c0d0-not-loaded")])[0]!;
    expect(run.sessionId).toBeNull();
    const live = new Set(["5d09c0d0-not-loaded"]);
    expect(listedRuns([{ run, state: run.state }], live).map((shown) => shown.run.nick)).toEqual(["OLD-JOB"]);
    expect(listedSessionId(run, live)).toBe("5d09c0d0-not-loaded");
    const both = new Set(["5d09c0d0-a", "5d09c0d0-b"]);
    expect(listedRuns([{ run, state: run.state }], both).map((shown) => shown.run.sessionId)).toEqual(["5d09c0d0-a", "5d09c0d0-b"]);
    expect(listedSessionId(run, both)).toBeNull();
  });

  describe("placeholders", () => {
    const WORK = "aaaaaaaa-1";
    const bare = (ids: string[], labels?: ReadonlyMap<string, { label: string }>) => listedRuns(runs(), new Set([WORK, ...ids]), labels);

    it("adds one working row for a live pane with no transcript run", () => {
      const [first, extra] = bare(["eeeeeeee-1"]);
      expect(first!.run.nick).toBe("WORK");
      expect(extra).toMatchObject({ state: "working", run: { id: "pane:eeeeeeee-1", nick: "eeeeeeee", model: null, provider: null, sessionId: "eeeeeeee-1", pane8: "eeeeeeee", messageIds: [], notes: [] } });
    });

    it("titles the row with the pane label and takes its model and provider", () => {
      const [, extra] = bare(["eeeeeeee-1"], new Map([["eeeeeeee-1", { label: "SIDE | Opus 5.5 | high" }]]));
      expect(extra!.run).toMatchObject({ nick: "SIDE", model: "Opus 5.5", provider: "claudeAgent" });
    });

    it("falls back to the pane id for a blank label", () => {
      expect(bare(["eeeeeeee-1"], new Map([["eeeeeeee-1", { label: "" }]]))[1]!.run.nick).toBe("eeeeeeee");
    });

    it("sorts after the real working rows", () => {
      expect(bare(["eeeeeeee-1"]).map((shown) => shown.run.nick)).toEqual(["WORK", "eeeeeeee"]);
    });

    it("lists every live pane up to the 128 per bot cap", () => {
      const ids = Array.from({ length: 128 }, (_, index) => `${String(index).padStart(8, "0")}-1`);
      const listed = listedRuns([], new Set(ids));
      expect(listed).toHaveLength(128);
      expect(new Set(listed.map((shown) => shown.run.id)).size).toBe(128);
    });

    it("lists nothing extra while liveness is unknown", () => {
      expect(listedRuns([], null)).toEqual([]);
    });

    it("never stands in for a transcript run", () => {
      expect(latestPaneRun([], WORK)).toBeUndefined();
    });
  });
});
