// @vitest-environment happy-dom
import { DatabaseSync } from "node:sqlite";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { callTool } from "../../server/drivers/terminal-proxy";
import { helperJobs as registry } from "../../server/helper-jobs";
import { commitLaunchNote } from "../../server/launch-note";
import type { Message } from "../../server/store";
import { helperJobs } from "@/lib/group-jobs";
import { shownWorkers, workerRuns } from "@/lib/worker-runs";
import { openWorkerCount } from "@/lib/worker-status";
import { activeMemberWorkers, groupMemberWorkers, MemberWorkerRows } from "./MemberWorkers";
import { listedFor, WorkerPage, type PeopleRoster, type WorkerSource } from "./WorkerRows";
import { ShowPaneButton } from "./ShowPaneButton";

const bot = { id: "pixel", name: "Pixel", color: "blue" };
const owner = { roomId: "room", personId: "host", botId: bot.id };
const sessionId = "aaaaaaaa-2222-4333-8444-555555555555";
const label = "BUILD | Claude | high";
const roster: PeopleRoster = { name: "Team", people: [], bots: [], strays: [
  { ...bot, owner: "host", avatar: bot, status: "idle", isLead: false },
] };

async function launch(id: string, name: string, script?: boolean, helperId?: string) {
  const rows: Message[] = [];
  await commitLaunchNote({
    access: { url: "http://fixture", token: "test" }, botId: bot.id, threadId: "room", member: bot, helperId,
    activePath: () => rows,
    appendMessage: (_, text, workerActivity, fields) => {
      const row: Message = { id, at: 1, role: "bot", kind: "launch", text, workerActivity, ...fields };
      rows.push(row);
      return row;
    },
  }, id, false, async () => Response.json({ label: name, sessionId: id, panes: [{ sessionId: id, script }] }));
  return rows[0]!;
}

function source(rows: Message[], ids: string[]): WorkerSource {
  const livePanes = new Set(ids);
  return { name: "Team", livePanes, runs: shownWorkers(workerRuns(rows), livePanes) };
}

it("places a launch under its group member before the first report", async () => {
  const workers = activeMemberWorkers(source([await launch(sessionId, label)], [sessionId]));
  const group = groupMemberWorkers(roster, workers);
  expect(group.strays).toEqual([]);
  expect(group.byBot.get(bot.id)).toHaveLength(1);
});

it("lists an automatically registered Windows helper once with its name, owner and PC", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    const jobs = registry(db, { owns: () => true, member: () => true });
    const run = "11111111-2222-4333-8444-555555555555";
    let helperId: string | undefined;
    const fetcher: typeof fetch = async (url, init) => {
      const body = JSON.parse(String(init?.body));
      if (String(url).endsWith("/helper-jobs")) {
        jobs.reserve(owner, body.jobId, "Home", body.after, body.nick);
        jobs.take(owner, body.jobId, run);
        return Response.json({ run });
      }
      if (String(url).endsWith("/open")) {
        expect(body.helperRun).toBe(run);
        return Response.json({ sessionId, generation: 1 });
      }
      if (String(url).endsWith("/launch-note")) helperId = body.helperId;
      return Response.json({});
    };
    await callTool("terminal_spawn", fetcher, { platform: "win32", sharedRoom: true, requestId: 42, host: "http://bridge", token: "grant", botId: bot.id, harness: "http://fixture", commsToken: "scoped" }, { label, command: "claude go" });
    const read = () => helperJobs({ helpers: jobs.read(owner, undefined, true), bots: [bot], people: [], host: "Me", me: { id: "host", host: true } });
    const start = source([await launch(sessionId, label, false, helperId)], [sessionId]);
    const opening = activeMemberWorkers({ ...start, helpers: read() });
    jobs.receipt(bot.id, sessionId, run, "start");
    const input = { ...start, helpers: read() };
    const workers = activeMemberWorkers(input);
    const group = groupMemberWorkers(roster, workers);
    const items = [...group.byBot.get(bot.id) ?? [], ...group.strays];
    expect(items).toHaveLength(1);
    expect(opening?.helpers).toEqual([]);
    expect(group.strays).toEqual([]);
    const html = renderToStaticMarkup(createElement(MemberWorkerRows, { items, livePanes: input.livePanes ?? null }));
    expect(html).toContain("BUILD");
    expect(html).toContain("Home");
    expect(renderToStaticMarkup(createElement(WorkerPage, { source: input, maximized: false, onClose: vi.fn() })).match(/<li>/g)).toHaveLength(1);
    expect(jobs.read(owner)[0]).toMatchObject({ nick: "BUILD" });
    expect(JSON.stringify(jobs.read(owner))).not.toContain(sessionId);
    const paged = { ...source([], [sessionId]), helpers: read() };
    expect(activeMemberWorkers(paged)?.runs[0].run).toMatchObject({ nick: "BUILD", botId: bot.id, pc: "Home" });
    jobs.receipt(bot.id, sessionId, run, "exit", 1);
    expect(activeMemberWorkers({ ...start, helpers: read() })?.runs.map(row => row.state)).toEqual(["failed"]);
  } finally {
    db.close();
  }
});

it.each(["desktop", "group", "synced"])("counts only the AI pane in %s Workers", async view => {
  const script = "bbbbbbbb-2222-4333-8444-555555555555";
  const rows = [await launch(sessionId, label, false), await launch(script, "CHECK | script | loop", true)];
  const input = source(rows, view === "synced" ? [] : [sessionId, script]);
  if (view === "synced") input.runs = shownWorkers(workerRuns(rows.map(row => ({ ...row, remoteWorker: true }))), input.livePanes!);
  if (view === "group") input.readRoster = () => roster;
  const listed = listedFor(input);
  const page = document.createElement("div");
  page.innerHTML = renderToStaticMarkup(createElement(WorkerPage, { source: input, maximized: false, onClose: vi.fn() }))
    + renderToStaticMarkup(createElement(ShowPaneButton, { threadId: "room", workers: input }));
  expect([listed.map(r => r.run.nick), openWorkerCount(listed, input.livePanes), page.querySelector("[data-worker-badge]")?.textContent]).toEqual([["BUILD"], 1, "1"]);
  expect(page.querySelectorAll("li")).toHaveLength(1);
  expect(page.textContent).toContain("1 worker");
  expect(page.textContent).not.toContain("CHECK");
  expect(activeMemberWorkers(input)?.runs).toHaveLength(1);
  const only = source([rows[1]!], [script]);
  expect(activeMemberWorkers(only)).toBeUndefined();
  expect(openWorkerCount(listedFor(only), only.livePanes)).toBe(0);
  expect(renderToStaticMarkup(createElement(WorkerPage, { source: only, maximized: false, onClose: vi.fn() }))).toContain("show-workers-empty");
});

it("uses the launch command even when the pane label suggests otherwise", async () => {
  const other = "bbbbbbbb-2222-4333-8444-555555555555";
  const input = source([await launch(sessionId, "Loop", true), await launch(other, "Build | script", false)], [sessionId, other]);
  expect(listedFor(input).map(({ run }) => run.nick)).toEqual(["Build"]);
});

it("shows a group's reported helper at work until its turn ends", async () => {
  const rows: Message[] = [];
  await commitLaunchNote({
    access: { url: "http://fixture", token: "test" }, botId: bot.id, threadId: "room", member: bot, activePath: () => rows,
    appendMessage: (_, text, workerActivity, fields) => {
      const row: Message = { id: sessionId, at: 1, role: "bot", kind: "launch", text, workerActivity, ...fields };
      rows.push(row);
      return row;
    },
  }, sessionId, false, async () => Response.json({ label, sessionId, panes: [{ sessionId, script: false, workerRecorded: true, workerActivity: { state: "working", at: 2 } }] }));
  rows.push({ id: "report", at: 3, role: "bot", kind: "note", from: { botId: bot.id, name: bot.name, color: bot.color }, workerSessionId: sessionId, text: "[pane aaaaaaaa] DONE BUILD branch=x sha=y dirty=no" });
  const states = () => activeMemberWorkers(source(rows, [sessionId]))?.runs.map((shown) => shown.state);
  expect(states()).toEqual(["working"]);
  rows[0] = { ...rows[0]!, workerActivity: { state: "ended", at: 4, recorded: true } };
  expect(states()).toEqual(["done"]);
});
