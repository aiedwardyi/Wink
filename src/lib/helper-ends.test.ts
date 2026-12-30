import { createHash, randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { Readable } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";

import { createTerminalHost } from "../../electron/terminal-host.mjs";
import { mailboxGrant, postPaneNote } from "../../electron/terminal-mailbox.mjs";
import { initialState, reducer } from "@/state/store";
import { translate } from "./i18n.ts";
import { paneActivities } from "./worker-state.ts";
import { listedRuns, rosterLabels, shownWorkers, workerRuns } from "./worker-runs.ts";
import { sidebarWorkerStatus } from "./worker-status.ts";
import { commitLaunchNote } from "../../server/launch-note.ts";
import { receiveMailboxPost } from "../../server/mailbox-delivery.ts";
import { createMailboxReceipts } from "../../server/mailbox-receipts.ts";
import { chatPanes, createPaneOwners, paneRoom } from "../../server/pane-owners.ts";
import { planPaneDelivery } from "../../server/pane-delivery.ts";
import { requestCredentials } from "../../server/phone-auth.ts";
import { Store, type Message } from "../../server/store.ts";
import { terminalResumeResponse } from "../../server/terminal-resume.ts";
import { terminalSendResponse } from "../../server/terminal-snapshot.ts";
import { workerPermissions } from "../../server/worker-permissions.ts";

type Platform = "win32" | "darwin" | "linux";
type Step = "enter" | "report" | "late report" | "end" | "exit" | "close" | "exit, report" | "exit, close" | "report, enter" | "new chat" | "200 other jobs";
type Road = { chat: "private" | "group"; from: "bot" | "phone"; restart: boolean; platform: Platform };
// The host's own type lists only what most tests call.
type Host = {
  attendBot(botId: string, sessionId: string, kind: string | undefined, text?: string, identity?: object): boolean;
  close(event: object, sessionId: string): Promise<unknown>;
  dispose(): Promise<void>;
  openForBot(botId: string, input: { label: string; command: string; caller: string }): Promise<{ sessionId: string; generation: number }>;
  paneLabels(sessions: Record<string, string[]>, scripts: Record<string, boolean>): Record<string, string[]>;
  readBot(botId: string, options: object): { panes: (Parameters<typeof paneActivities>[0][number] & { label: string | null; main: boolean; exited: boolean })[] };
  sendBot(botId: string, input: object, by?: { person: boolean }): Promise<{ submittedAt: number }>;
  shareOpen(): Promise<void>;
};

const SECRET = "a".repeat(64);
const LABEL = "W1 | Astra | high";
const BODY = "가".repeat(3000) + "\nlast line";
const access = { url: "http://bridge.invalid", token: "test" };
// Only PowerShell adds the hash of its line to the start mark.
const started = (platform: Platform, id: string, line: string) =>
  `\x1b]133;C;${id};${platform === "win32" ? createHash("sha256").update(line).digest("base64") : ""}\x07${line}\r\n`;

afterEach(() => vi.useRealTimers());

async function desk({ chat, from, restart, platform }: Road) {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date", "performance"] });
  const fresh = () => new Store(() => ({ instanceId: "fixture", model: "m" }));
  let store = fresh();
  const bot = store.createBot({ name: "Ada" });
  const group = store.createGroup("Crew", [bot.id, store.createBot({ name: "Ben" }).id]);
  const chatId = () => chat === "group" ? group.threadId : store.bot(bot.id)!.threadId;
  const inRoom = (id: string, thread: string) => store.groupByThread(thread)?.memberIds.includes(id) ?? false;
  const owners = () => createPaneOwners({
    store, caller: () => ({ botId: bot.id, threadId: chatId() }), room: (id) => id,
    resolve: () => ({ driverKind: "codex", instanceId: "fixture" }), launchedHere: () => () => true,
  });
  let panes = owners();
  let away = false;
  let typing = false;
  const children: { data(text: string): void; exit(end: { exitCode: number }): void }[] = [];
  const owner = { id: 1, mainFrame: {}, isDestroyed: () => false, send() {} };
  const receipts = createMailboxReceipts(Promise.resolve([]));
  const deliver = async (headers: Record<string, string>, body: string) => {
    if (away) throw new Error("away");
    const req = Object.assign(Readable.from([Buffer.from(body)]), { headers }) as unknown as IncomingMessage;
    return receiveMailboxPost(req, {
      store, secret: SECRET, origin: "here", receipts,
      thread: (scope) => paneRoom(scope.bot, scope.pane, inRoom), roomWorker: (scope, thread) => store.groupByThread(thread) ? { botId: scope.bot } : undefined,
      label: async () => LABEL, auto: async (scope, text, identity) => host.attendBot(scope.bot, scope.pane, "auto", text, identity),
      attention: async (scope, kind, text) => { host.attendBot(scope.bot, scope.pane, kind, text); }, refresh() {}, reported() {}, notify() {}, arrived() {},
    });
  };
  // SAFETY: the fixture gives the host every dependency these roads reach.
  const host: Host = createTerminalHost({
    authorize() {}, owner: () => owner, resolveCwd: async () => tmpdir(), platform, env: { SHELL: platform === "darwin" ? "/bin/zsh" : "/bin/bash" },
    freeMemory: () => 1024 ** 4, setPriority() {}, stallCheckMs: 500, workerAccountsEnabled: false,
    mailbox: async () => ({ url: "http://127.0.0.1:9", token: SECRET }),
    notePane: (mail: { url: string; token: string }, scope: { pane: string; bot: string; teacher: string }, text: string, _fetch: unknown, identity: Parameters<typeof postPaneNote>[4], permission: Parameters<typeof postPaneNote>[5]) => postPaneNote(mail, scope, text,
      async (_url, init) => { const { status, body } = await deliver(init!.headers as Record<string, string>, String(init!.body)); return Response.json(body, { status }); }, identity, permission),
    workerLaunch: async (input: { mode: string }) => {
      if (away) throw new Error("away");
      if (input.mode === "panes") await panes.started(input as never);
      else if (input.mode === "pane") panes.claim(input as never);
      return { kind: "pane" };
    },
    loadPty: () => ({ spawn: () => {
      const child = { pid: 101, data(_text: string) {}, exit() {}, onData(fn: never) { this.data = fn; }, onExit(fn: never) { this.exit = fn; }, write(text: string) { if (typing) this.data(text.replaceAll("\r", "\r\n")); }, resize() {}, kill() {} };
      children.push(child);
      return child;
    } }),
  } as never) as never;
  const pass = async (ms: number) => {
    for (let left = ms; left > 0; left -= 1_000) {
      vi.advanceTimersByTime(Math.min(left, 1_000));
      for (let turn = 0; turn < 10; turn++) await new Promise((resolve) => setImmediate(resolve));
    }
  };
  const read = async (_url: unknown, init?: RequestInit) => Response.json(init?.body
    ? await host.sendBot(bot.id, JSON.parse(String(init.body)), { person: true })
    : host.readBot(bot.id, { sessionId: pane.sessionId }));
  const note = (submittedAt?: number) => commitLaunchNote({
    access, botId: bot.id, threadId: chatId(), member: chat === "group" ? bot : undefined, submittedAt, activeLeaf: (id) => store.activeLeaf(id),
    appendMessage: (id, text, workerActivity, fields) => store.appendMessage(id, { role: "bot", kind: "launch", text, ...fields, workerActivity }),
  }, pane.sessionId, submittedAt !== undefined, read as typeof fetch);
  const pane = await host.openForBot(bot.id, { label: LABEL, command: "claude go", caller: "turn" });
  const child = children[0]!;
  const begin = async (line: string) => { child.data(started(platform, pane.sessionId, line)); await pass(1_000); };
  child.data(`\x1b]133;D;${pane.sessionId};0\x07`);
  await begin("claude go");
  await note();

  let job = 0;
  let firstReport = Date.now();
  const report = (queued?: number) => {
    const text = `DONE W1 branch=x sha=y dirty=no\njob ${job}\n${BODY}`;
    const headers = { authorization: `Bearer ${mailboxGrant(SECRET, pane.sessionId, bot.id, bot.id)}`, "x-orbit-pane": pane.sessionId, "x-orbit-bot": bot.id, "x-orbit-teacher": bot.id };
    return deliver(headers, JSON.stringify({ kind: "report", text, ...(queued && { messageId: randomUUID(), sentAt: queued, queued: true }) }));
  };
  const enter = async (first?: () => unknown) => {
    const text = `claude next ${job + 1}`;
    const clicked = Date.now();
    await pass(100);
    await first?.();
    await pass(100);
    job++;
    child.data(`\x1b]133;D;${pane.sessionId};0\x07`);
    if (from === "phone") {
      typing = true;
      expect((await terminalSendResponse(access, bot.id, { sessionId: pane.sessionId, generation: pane.generation, text: `${text}\r` }, read as typeof fetch)).status).toBe(200);
      typing = false;
      await begin(text);
      await terminalResumeResponse({ store, access, credentials: requestCredentials(false, false, true, undefined) }, bot.id, { sessionId: pane.sessionId, submittedAgo: Date.now() - clicked }, read as typeof fetch);
    } else {
      const { submittedAt } = await host.sendBot(bot.id, { sessionId: pane.sessionId, generation: pane.generation, text: `${text}\r` });
      await begin(text);
      await note(submittedAt);
    }
  };
  const steps: Record<Step, () => unknown> = {
    enter: () => enter(),
    // The report lands between the click and the Enter.
    "report, enter": () => enter(report),
    report: () => report(),
    "late report": () => report(firstReport),
    end: () => child.data(`bye\r\n\x1b]133;D;${pane.sessionId};1\x07`),
    exit: () => child.exit({ exitCode: 1 }),
    close: () => host.close({ sender: owner, senderFrame: owner.mainFrame }, pane.sessionId),
    "exit, report": () => { child.exit({ exitCode: 1 }); return report(); },
    "exit, close": () => { child.exit({ exitCode: 1 }); return steps.close(); },
    "new chat": () => store.createTask(bot.id),
    "200 other jobs": () => {
      const from = chat === "group" ? { from: { botId: bot.id, name: bot.name, color: bot.color } } : {};
      for (let i = 0; i < 201; i++) {
        const other = randomUUID();
        store.appendMessage(chatId(), { role: "bot", kind: "launch", text: `Launched J${i}\nSession: ${other}`, workerActivity: { state: "ended", at: Date.now(), open: false }, ...from });
        store.appendMessage(chatId(), { role: "bot", kind: "note", workerSessionId: other, text: `[pane ${other.slice(0, 8)}] [J${i}] from Ada (${bot.id}): DONE J${i} branch=x sha=y dirty=no` });
      }
    },
  };

  let page = initialState;
  /** What each place shows of the helper: its states here, on the phone, on another PC, and the number under the bot. */
  const shown = () => {
    const rows = store.activePath(chatId());
    const sessions: Record<string, string[]> = {};
    const scripts: Record<string, boolean> = {};
    const labels = host.paneLabels(sessions, scripts);
    const answer = chatPanes({ counts: {}, panes: labels, sessions, scripts }, (id) => store.bot(id)?.threadId, inRoom);
    if (!("threads" in answer)) throw new Error("no panes");
    const [mine = [], other = []] = chat === "group" ? [answer.threads[group.threadId], answer.threads[bot.id]] : [answer.threads[bot.id], answer.threads[group.threadId]];
    expect(other).toEqual([]);
    const live = new Set(mine.map(({ sessionId }) => sessionId));
    const listed = host.readBot(bot.id, { panesOnly: true }).panes;
    const activities = paneActivities(listed);
    const states = (messages: Message[], older?: Message[]) => listedRuns(shownWorkers(workerRuns(messages, older), live, activities), live, rosterLabels(mine), undefined, activities).map(({ state }) => state);
    const permissions = workerPermissions(chatId(), store.activeLeaf(chatId()));
    // The page's own look at the panes, when the read of every chat's panes failed.
    const failed = reducer({ ...page, groups: [{ ...group, messages: store.activePath(group.threadId) }] as never }, {
      type: "setBotTerminalPanes", botId: bot.id, launched: workerRuns(store.activePath(store.bot(bot.id)!.threadId)).flatMap(({ sessionId }) => sessionId ?? []),
      panes: listed.filter(({ main, exited }) => !main && !exited).map(({ sessionId, label }) => ({ sessionId, label: label ?? "" })),
    });
    expect((failed.terminalThreads?.[bot.id] ?? []).map(({ sessionId }) => sessionId)).toEqual(chat === "group" ? [] : [...live]);
    page = reducer(page, { type: "setTerminalPanes", panes: answer.panes, threads: answer.threads });
    const away = workerRuns(rows.map((row) => row.kind === "launch" ? { ...row, remoteWorker: true } : row));
    return {
      here: states(rows), phone: states(rows.slice(-1), permissions),
      elsewhere: rows.some((row) => row.kind === "launch") && shownWorkers(away, new Set()).filter(({ run }) => run.activity?.open).map(({ state }) => state),
      number: sidebarWorkerStatus(rows, mine, (key, values) => translate("en", key, values), permissions),
    };
  };
  const heard = () => {
    const own = store.bot(bot.id)!.tasks!.map((task) => task.threadId);
    const read = (chats: string[]) => chats.flatMap((id) => store.activePath(id));
    const rows = read(chat === "group" ? [group.threadId] : own).filter(({ workerSessionId = pane.sessionId }) => workerSessionId === pane.sessionId);
    const task = { paneNotesDeliveredId: undefined as string | undefined, paneNotesPendingIds: undefined as string[] | undefined };
    const told: string[] = [];
    for (let turn = 0; turn < 10; turn++) {
      const { ids, pendingIds } = planPaneDelivery(rows, new Set(), task, 128_000);
      if (!ids.length) break;
      told.push(...ids);
      const left = pendingIds.filter((id) => !ids.includes(id));
      Object.assign(task, { paneNotesDeliveredId: ids.at(-1), paneNotesPendingIds: left.length ? left : undefined });
    }
    const notes = rows.filter((row) => row.kind === "note" && !row.quiet);
    expect(told).toEqual(notes.map(({ id }) => id));
    for (const { text } of notes) if (text?.includes("DONE W1")) expect(text).toContain(BODY);
    expect(read(chat === "group" ? own : [group.threadId]).filter((row) => row.kind === "note")).toEqual([]);
    return notes.filter((row) => !row.queuedReport?.historical).map(({ text = "" }) => /\b(DONE|FINISHED|EXITED)\b/.exec(text)?.[1] ?? text);
  };
  return {
    host, shown, heard,
    async take(step: Step) {
      if (step === "report") firstReport = Date.now();
      // The server is away while it happens, and back before the next look.
      away = restart && !step.includes("enter") && !step.includes("report");
      await steps[step]();
      await pass(10);
      if (restart) {
        store = fresh();
        panes = owners();
        away = false;
        await host.shareOpen();
      }
      await pass(3_000);
    },
    settle: () => pass(200_000),
  };
}

const ROADS: { steps: Step[]; told: string[]; only?: Road["chat"] }[] = [
  { steps: ["report", "exit", "close"], told: ["DONE"] },
  { steps: ["report", "close"], told: ["DONE"] },
  { steps: ["report", "end", "close"], told: ["DONE"] },
  { steps: ["exit, report", "close"], told: ["DONE"] },
  { steps: ["exit", "close"], told: ["EXITED"] },
  { steps: ["exit, close"], told: ["EXITED"] },
  { steps: ["end"], told: ["FINISHED"] },
  { steps: ["report", "enter", "end", "close"], told: ["DONE", "FINISHED"] },
  { steps: ["report", "enter", "exit, close"], told: ["DONE", "EXITED"] },
  { steps: ["report", "enter", "report", "exit"], told: ["DONE", "DONE"] },
  { steps: ["report", "enter", "late report", "report", "close"], told: ["DONE", "DONE"] },
  { steps: ["report, enter", "report", "close"], told: ["DONE", "DONE"] },
  { steps: ["report", "200 other jobs", "close"], told: ["DONE"] },
  { steps: ["new chat", "report", "close"], told: ["DONE"], only: "private" },
  { steps: ["new chat", "exit, close"], told: ["EXITED"], only: "private" },
  { steps: ["new chat", "enter", "report", "end"], told: ["DONE"], only: "private" },
];
const PLACES: Omit<Road, "platform">[] = [
  { chat: "private", from: "bot", restart: false }, { chat: "private", from: "bot", restart: true },
  { chat: "private", from: "phone", restart: false }, { chat: "private", from: "phone", restart: true },
  { chat: "group", from: "bot", restart: false }, { chat: "group", from: "bot", restart: true },
];
const PLATFORMS: Platform[] = ["win32", "darwin", "linux"];

/** What every place has to show after a step; nothing once the pane is gone. */
const after = (step: Step, before?: string) => {
  if (step === "report") return "done";
  if (step === "200 other jobs") return before;
  if (step === "end") return before === "done" ? "done" : "ended";
  return step.includes("exit") || step === "close" ? undefined : "working";
};

it.each(ROADS.flatMap(({ only, ...road }) => PLACES.filter(({ chat }) => !only || chat === only).flatMap((place) => PLATFORMS.map((platform) => ({ ...road, ...place, platform })))))(
  "$steps in a $chat chat, typed by the $from, restart $restart, on $platform", async ({ steps, told, ...road }) => {
    const f = await desk(road);
    try {
      let state: string | undefined = "working";
      const agree = (step: string) => {
        const { here, phone, elsewhere, number } = f.shown();
        const states = state ? [state] : [];
        expect({ step, here, phone, elsewhere: elsewhere || states, number }).toEqual({ step, here: states, phone: states, elsewhere: states, number: state === "working" ? "1 worker" : "" });
      };
      agree("start");
      for (const step of steps) {
        await f.take(step);
        state = after(step, state);
        agree(step);
      }
      await f.settle();
      expect(f.heard()).toEqual(told);
    } finally { await f.host.dispose(); }
  });
