import { existsSync, readFileSync } from "node:fs";
import { mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { VerifyCardData } from "../shared/live-verify.ts";
import type { Message } from "./store.ts";
import { triesPath } from "./tries.ts";
import { createVerifyAuto } from "./verify-auto.ts";
import { createVerifyDoc, type DocStart } from "./verify-doc.ts";
import { readReplay } from "./verify-replay.ts";
import { createTempDirs } from "./testing/cleanup.ts";
import { docxFixture } from "./testing/docx-fixture.ts";

const temps = createTempDirs();
const LINES = Array.from({ length: 60 }, (_, i) => `${i + 1}번째 문단입니다. 오늘 회의에서 정한 내용을 차례로 적어 둡니다.`);
let root: string;
let messages: Message[];
let busy: boolean;
let on: boolean;
let generate: ReturnType<typeof vi.fn<(prompt: string, opts?: { signal?: AbortSignal }) => Promise<string>>>;
let engine: { generateText: typeof generate } | null;
let log: ReturnType<typeof vi.fn<(line: string) => void>>;
let fix: ReturnType<typeof vi.fn<(botId: string, threadId: string, prompt: string, failed: () => void, ready: () => Promise<boolean>) => Promise<boolean>>>;
let doc: ReturnType<typeof createVerifyDoc>;
const start = (paths: string[], humanId = "human"): DocStart => ({ botId: "bot", threadId: "thread", roots: [root], paths, humanId });
const slip = (...quotes: [string, string][]) => JSON.stringify({ findings: quotes.map(([quote, fix]) => ({ kind: "spelling", quote, fix, note: "맞춤법" })), names: [], dates: [] });
const slipped = () => generate.mockResolvedValueOnce(slip(["회의에서", "회의에서는"]));
const write = (edits: Record<number, string>) => writeFile(join(root, "script.md"), LINES.map((line, i) => edits[i] ?? line).join("\n"));
const fixEnded = () => doc.ended({ threadId: "thread", docFix: doc.fixTurn("bot", "thread", fix.mock.calls.at(-1)![2]) });
const cards = () => messages.filter(message => message.verify).map(message => message.verify as VerifyCardData);
const tries = () => {
  const path = triesPath("bot");
  // A poll can land mid-append: keep only rows that ended with their newline.
  return existsSync(path) ? readFileSync(path, "utf8").split("\n").slice(0, -1).map(line => JSON.parse(line)).filter(row => row.files[0] === join(root, "script.md")) : [];
};
const done = () => vi.waitFor(() => expect(cards().at(-1)?.status).toBe("completed"), { timeout: 5_000 });
const store = {
  bot: () => ({ id: "bot", name: "Atlas", color: "blue" }),
  conversationForBot: () => ({ bot: { id: "bot" }, group: undefined }),
  appendMessage: (_threadId: string, message: Omit<Message, "id" | "at">) => {
    const row = { ...message, id: `m${messages.length}`, at: Date.now() } as Message;
    messages.push(row);
    return row;
  },
  patchMessage: (_threadId: string, id: string, patch: Partial<Message>) => {
    const index = messages.findIndex(message => message.id === id);
    if (index < 0) return null;
    messages[index] = { ...messages[index]!, ...patch };
    return messages[index]!;
  },
  messagesFor: () => messages,
};

afterEach(() => { doc.dispose(); temps.remove(); });

beforeEach(async () => {
  root = await realpath(temps.make(join(tmpdir(), "wink-verify-doc-")));
  messages = [];
  busy = false;
  on = true;
  generate = vi.fn().mockResolvedValue(JSON.stringify({ findings: [], names: [], dates: [] }));
  engine = { generateText: generate };
  log = vi.fn();
  fix = vi.fn().mockResolvedValue(true);
  doc = createVerifyDoc({ store: store as never, instanceFor: () => engine, busy: () => busy, enabled: () => on, fix, deviceId: () => "device", log, quietMs: 20 });
  await writeFile(join(root, "script.md"), LINES.join("\n"));
});

it("checks a document once after 20 quick edits", async () => {
  slipped();
  for (let i = 0; i < 20; i++) doc.schedule(start(["script.md"]));
  await done();
  await delay(60);
  expect(cards()).toHaveLength(1);
  expect(generate).toHaveBeenCalledTimes(1);
  expect(cards()[0]).toMatchObject({ owner: "bot", site: "script.md", mode: "auto", doc: { pages: 2, lines: 60, chunks: [1, 1] } });
});

it("does not check the same content twice", async () => {
  slipped();
  doc.schedule(start(["script.md"]));
  await done();
  doc.schedule(start(["script.md"]));
  await delay(100);
  expect(cards()).toHaveLength(1);
  expect(generate).toHaveBeenCalledTimes(1);
});

it("waits while the bot is still working", async () => {
  busy = true;
  doc.schedule(start(["script.md"]));
  await delay(100);
  expect(generate).not.toHaveBeenCalled();
  busy = false;
  await vi.waitFor(() => expect(generate).toHaveBeenCalledOnce());
});

it("skips dev files, notes in code projects, memory, small files and other kinds, but checks a .docx anywhere", async () => {
  const big = LINES.join("\n");
  await mkdir(join(root, "app"), { recursive: true });
  await mkdir(join(root, "memory"), { recursive: true });
  await writeFile(join(root, "README.md"), big);
  await writeFile(join(root, "app", "package.json"), "{}");
  await writeFile(join(root, "app", "notes.md"), big);
  await writeFile(join(root, "memory", "today.md"), big);
  await writeFile(join(root, "small.txt"), "짧은 메모");
  await writeFile(join(root, "page.html"), big);
  for (const path of ["README.md", "app/notes.md", "memory/today.md", "small.txt", "page.html", "../outside.md"]) doc.schedule(start([path]));
  await delay(150);
  expect(generate).not.toHaveBeenCalled();
  await writeFile(join(root, "app", "brief.docx"), docxFixture(LINES));
  slipped();
  doc.schedule(start(["app/brief.docx"]));
  await done();
  expect(cards()[0]!.site).toBe("app/brief.docx");
});

it("reports findings by line and page, then counts them fixed on the next check", async () => {
  await write({ 49: "계약서는 다음 주에 보내 드리면 되요." });
  generate.mockResolvedValueOnce(slip(["되요", "돼요"]));
  doc.schedule(start(["script.md"], "first"));
  await done();
  expect(cards()[0]!.doc).toMatchObject({ by: { spelling: 1 }, findingTotal: 1, findings: [{ kind: "spelling", line: 50, page: 2, quote: "되요", fix: "돼요", note: "맞춤법" }] });
  await write({ 49: "계약서는 다음 주에 보내 드리면 돼요." });
  doc.schedule(start(["script.md"], "second"));
  await vi.waitFor(() => expect(cards()).toHaveLength(2));
  await done();
  expect(cards()[1]).toMatchObject({ fixed: 1, doc: { findingTotal: 0 } });
});

it("hands findings to the bot's fix turn, then rechecks the fixed file on the same card", async () => {
  await write({ 49: "계약서는 다음 주에 보내 드리면 되요." });
  generate.mockResolvedValueOnce(slip(["되요", "돼요"]));
  doc.schedule(start(["script.md"]));
  await vi.waitFor(() => expect(fix).toHaveBeenCalledOnce());
  const [botId, threadId, prompt] = fix.mock.calls[0]!;
  expect([botId, threadId]).toEqual(["bot", "thread"]);
  expect(prompt).toContain(join(root, "script.md"));
  expect(prompt).toContain(`{"page":2,"line":50,"kind":"spelling","quote":"되요","fix":"돼요","note":"맞춤법"}`);
  expect(cards()[0]).toMatchObject({ status: "completed", doc: { fixing: true, findingTotal: 1 } });
  doc.ended({ threadId: "thread" });
  await delay(60);
  expect(generate).toHaveBeenCalledOnce();
  await write({ 49: "계약서는 다음 주에 보내 드리면 돼요." });
  fixEnded();
  await vi.waitFor(() => expect(cards()[0]).toMatchObject({ status: "completed", fixed: 1, doc: { findingTotal: 0, fixedFindings: [{ quote: "되요", fix: "돼요" }] } }));
  expect(cards()).toHaveLength(1);
  expect(cards()[0]!.doc!.fixing).toBeUndefined();
  expect(generate).toHaveBeenCalledTimes(2);
  expect(fix).toHaveBeenCalledOnce();
});

it("shows no card while a check runs, nor while its fix is rechecked", async () => {
  await write({ 49: "계약서는 다음 주에 보내 드리면 되요." });
  let reply!: (text: string) => void;
  const held = () => new Promise<string>(resolve => { reply = resolve; });
  generate.mockImplementationOnce(held);
  doc.schedule(start(["script.md"]));
  await vi.waitFor(() => expect(generate).toHaveBeenCalledOnce());
  expect(messages).toHaveLength(0);
  reply(slip(["되요", "돼요"]));
  await vi.waitFor(() => expect(fix).toHaveBeenCalledOnce());
  expect(cards()).toMatchObject([{ status: "completed", doc: { fixing: true, findingTotal: 1 } }]);
  await write({ 49: "계약서는 다음 주에 보내 드리면 돼요." });
  generate.mockImplementationOnce(held);
  fixEnded();
  await vi.waitFor(() => expect(generate).toHaveBeenCalledTimes(2));
  expect(cards()).toMatchObject([{ status: "completed", doc: { findingTotal: 1 } }]);
  expect(cards()[0]!.live).toBeUndefined();
  reply(JSON.stringify({ findings: [], names: [], dates: [] }));
  await vi.waitFor(() => expect(cards()).toMatchObject([{ status: "completed", fixed: 1, doc: { findingTotal: 0 } }]));
});

it("leaves no card when a check finds nothing", async () => {
  doc.schedule(start(["script.md"]));
  await vi.waitFor(() => expect(generate).toHaveBeenCalledOnce());
  await write({ 49: "계약서는 다음 주에 보내 드리면 되요." });
  generate.mockResolvedValueOnce(slip(["되요", "돼요"]));
  doc.schedule(start(["script.md"]));
  await done();
  expect(messages).toHaveLength(1);
  expect(cards()[0]!.doc!.findingTotal).toBe(1);
});

it("shows a check that could not finish only at its end", async () => {
  let fail!: (error: Error) => void;
  generate.mockImplementationOnce(() => new Promise<string>((_resolve, reject) => { fail = reject; }));
  doc.schedule(start(["script.md"]));
  await vi.waitFor(() => expect(generate).toHaveBeenCalledOnce());
  expect(messages).toHaveLength(0);
  fail(new Error("offline"));
  await vi.waitFor(() => expect(cards()).toMatchObject([{ status: "blocked", errorCode: "internal" }]));
});

it("saves a document check and its fixed recheck as two linked tries", async () => {
  await write({ 49: "계약서는 다음 주에 보내 드리면 되요." });
  generate.mockResolvedValueOnce(slip(["되요", "돼요"]));
  doc.schedule(start(["script.md"]));
  await vi.waitFor(() => expect(fix).toHaveBeenCalledOnce());
  await write({ 49: "계약서는 다음 주에 보내 드리면 돼요." });
  fixEnded();
  await vi.waitFor(() => expect(tries()).toHaveLength(2));
  const [first, second] = tries();
  expect(first).toMatchObject({ bot: "bot", chat: "thread", try: 1, expected: 0, got: 1, fixed: false, status: "completed" });
  expect(second).toMatchObject({ bot: "bot", chat: "thread", episode: first.episode, try: 2, expected: 0, got: 0, fixed: true, status: "completed" });
});

it("saves a recheck that could not read every part as no reading, never as fixed", async () => {
  const long = Array.from({ length: 900 }, (_, i) => `${i + 1}번째 문단입니다. 오늘 회의에서 정한 내용을 차례로 적어 둡니다.`);
  long[49] = "계약서는 다음 주에 보내 드리면 되요.";
  await writeFile(join(root, "script.md"), long.join("\n"));
  generate.mockResolvedValueOnce(slip(["되요", "돼요"]));
  doc.schedule(start(["script.md"]));
  await vi.waitFor(() => expect(fix).toHaveBeenCalledOnce());
  long[49] = "계약서는 다음 주에 보내 드리면 돼요.";
  await writeFile(join(root, "script.md"), long.join("\n"));
  generate.mockRejectedValueOnce(new Error("offline"));
  fixEnded();
  await vi.waitFor(() => expect(tries()).toHaveLength(2));
  const [first, second] = tries();
  expect(first).toMatchObject({ try: 1, got: 1, status: "completed" });
  expect(second).toMatchObject({ episode: first.episode, try: 2, got: null, fixed: false, status: "completed" });
});

it("saves a check of a document cut at the cap as no reading, never as fixed", async () => {
  const huge = Array.from({ length: 9_000 }, (_, i) => `${i + 1}번째 문단입니다. 오늘 회의에서 정한 내용을 차례로 적어 둡니다.`);
  await writeFile(join(root, "script.md"), huge.join("\n"));
  doc.schedule(start(["script.md"]));
  await vi.waitFor(() => expect(tries()).toHaveLength(1), { timeout: 5_000 });
  expect(cards().at(-1)?.doc?.cut).toBeGreaterThan(0);
  expect(tries()[0]).toMatchObject({ try: 1, got: null, fixed: false, status: "completed" });
});

it("saves a quiet clean document check as a try, with no card", async () => {
  doc.schedule(start(["script.md"]));
  await vi.waitFor(() => expect(tries()).toHaveLength(1));
  expect(messages).toHaveLength(0);
  expect(tries()[0]).toMatchObject({ try: 1, expected: 0, got: 0, fixed: false, status: "completed" });
});

it("saves a document check that could not finish as no reading", async () => {
  generate.mockRejectedValueOnce(new Error("offline"));
  doc.schedule(start(["script.md"]));
  await vi.waitFor(() => expect(tries()).toHaveLength(1));
  expect(tries()[0]).toMatchObject({ got: null, fixed: false, status: "blocked" });
});

it("waits until the bot is free to start the fix turn, and retries a busy start", async () => {
  await write({ 49: "계약서는 다음 주에 보내 드리면 되요." });
  generate.mockImplementationOnce(async () => { busy = true; return slip(["되요", "돼요"]); });
  fix.mockResolvedValueOnce(false);
  doc.schedule(start(["script.md"]));
  await done();
  await delay(80);
  expect(fix).not.toHaveBeenCalled();
  expect(cards()[0]!.doc!.fixing).toBe(true);
  busy = false;
  await vi.waitFor(() => expect(fix).toHaveBeenCalledTimes(2));
});

it("drops bot is fixing when the fix turn changed nothing", async () => {
  await write({ 49: "계약서는 다음 주에 보내 드리면 되요." });
  generate.mockResolvedValueOnce(slip(["되요", "돼요"]));
  doc.schedule(start(["script.md"]));
  await vi.waitFor(() => expect(fix).toHaveBeenCalledOnce());
  fixEnded();
  await vi.waitFor(() => expect(cards()[0]!.doc!.fixing).toBeUndefined());
  expect(cards()[0]).toMatchObject({ status: "completed", doc: { findingTotal: 1 } });
  expect(cards()[0]!.fixed).toBeUndefined();
  expect(generate).toHaveBeenCalledOnce();
});

it("never hands back a finding the bot left", async () => {
  await write({ 10: "회의는 오후 세시에 시작 했다.", 49: "계약서는 다음 주에 보내 드리면 되요." });
  generate.mockResolvedValueOnce(slip(["시작 했다", "시작했다"], ["되요", "돼요"]));
  doc.schedule(start(["script.md"]));
  await vi.waitFor(() => expect(fix).toHaveBeenCalledOnce());
  await write({ 10: "회의는 오후 세시에 시작 했다." });
  generate.mockResolvedValueOnce(slip(["시작 했다", "시작했다"]));
  fixEnded();
  await vi.waitFor(() => expect(cards()[0]).toMatchObject({ status: "completed", fixed: 1, doc: { findingTotal: 1 } }));
  await delay(60);
  expect(fix).toHaveBeenCalledOnce();
  expect(cards()[0]!.doc!.fixing).toBeUndefined();
});

it("never counts a finding as fixed while its words are still in the document", async () => {
  await write({ 10: "회의는 오후 세시에 시작 했다.", 49: "계약서는 다음 주에 보내 드리면 되요." });
  generate.mockResolvedValueOnce(slip(["시작 했다", "시작했다"], ["되요", "돼요"]));
  doc.schedule(start(["script.md"]));
  await vi.waitFor(() => expect(fix).toHaveBeenCalledOnce());
  await write({ 10: "회의는 오후 세시에 시작 했다." });
  fixEnded();
  await vi.waitFor(() => expect(cards()[0]).toMatchObject({ status: "completed", fixed: 1, doc: { findingTotal: 1, findings: [{ quote: "시작 했다" }], fixedFindings: [{ quote: "되요" }] } }));
});

it("drops the fix and checks again when the file changed while the bot was busy", async () => {
  await write({ 49: "계약서는 다음 주에 보내 드리면 되요." });
  generate.mockImplementationOnce(async () => { busy = true; return slip(["되요", "돼요"]); });
  doc.schedule(start(["script.md"]));
  await done();
  await write({ 49: "계약서는 다음 주에 보내 드리면 됩니다." });
  busy = false;
  await vi.waitFor(() => expect(generate).toHaveBeenCalledTimes(2));
  await delay(80);
  expect(fix).not.toHaveBeenCalled();
});

it("drops a queued room fix and checks again when the file changed before it dispatched", async () => {
  let ready: (() => Promise<boolean>) | undefined;
  await write({ 49: "계약서는 다음 주에 보내 드리면 되요." });
  generate.mockResolvedValueOnce(slip(["되요", "돼요"]));
  fix.mockImplementationOnce(async (_botId, _threadId, _prompt, _failed, queued) => { ready = queued; return true; });
  doc.schedule(start(["script.md"]));
  await vi.waitFor(() => expect(fix).toHaveBeenCalledOnce());
  await write({ 49: "계약서는 다음 주에 보내 드리면 됩니다." });
  expect(await ready!()).toBe(false);
  await vi.waitFor(() => expect(generate).toHaveBeenCalledTimes(2));
  await vi.waitFor(() => expect(cards()[0]!.doc!.fixing).toBeUndefined());
  expect(cards()).toHaveLength(1);
});

it("lets a queued room fix dispatch when its file is unchanged", async () => {
  let ready: (() => Promise<boolean>) | undefined;
  await write({ 49: "계약서는 다음 주에 보내 드리면 되요." });
  generate.mockResolvedValueOnce(slip(["되요", "돼요"]));
  fix.mockImplementationOnce(async (_botId, _threadId, _prompt, _failed, queued) => { ready = queued; return true; });
  doc.schedule(start(["script.md"]));
  await vi.waitFor(() => expect(fix).toHaveBeenCalledOnce());
  expect(await ready!()).toBe(true);
  expect(cards()[0]!.doc!.fixing).toBe(true);
});

it("spends neither findings nor rounds on a fix dropped before it dispatched", async () => {
  await write({ 49: "계약서는 다음 주에 보내 드리면 되요." });
  generate.mockImplementationOnce(async () => { busy = true; return slip(["되요", "돼요"]); });
  doc.schedule(start(["script.md"]));
  await done();
  generate.mockImplementationOnce(async () => { busy = true; return slip(["되요", "돼요"]); });
  await write({ 10: "덧붙인 문단입니다.", 49: "계약서는 다음 주에 보내 드리면 되요." });
  busy = false;
  await vi.waitFor(() => expect(generate).toHaveBeenCalledTimes(2));
  await vi.waitFor(() => expect(cards()[0]!.doc!.fixing).toBe(true));
  generate.mockResolvedValueOnce(slip(["되요", "돼요"]));
  await write({ 10: "덧붙인 문단을 고쳤습니다.", 49: "계약서는 다음 주에 보내 드리면 되요." });
  busy = false;
  await vi.waitFor(() => expect(generate).toHaveBeenCalledTimes(3));
  await vi.waitFor(() => expect(fix).toHaveBeenCalledOnce());
  expect(fix.mock.calls[0]![2]).toContain(`"quote":"되요"`);
});

it("spends neither findings nor rounds on a fix a newer check replaced before it started", async () => {
  await write({ 49: "계약서는 다음 주에 보내 드리면 되요." });
  generate.mockResolvedValue(slip(["되요", "돼요"]));
  doc.schedule(start(["script.md"]));
  for (const [i, line] of ["덧붙인 문단입니다.", "덧붙인 문단을 고쳤습니다."].entries()) {
    await vi.waitFor(() => expect(fix).toHaveBeenCalledTimes(i + 1));
    await write({ 10: line, 49: "계약서는 다음 주에 보내 드리면 되요." });
    doc.schedule(start(["script.md"]));
  }
  await vi.waitFor(() => expect(fix).toHaveBeenCalledTimes(3));
  expect(fix.mock.calls[2]![2]).toContain(`"quote":"되요"`);
});

it("checks a file only the scan found but never fixes it", async () => {
  await write({ 49: "계약서는 다음 주에 보내 드리면 되요." });
  generate.mockResolvedValueOnce(slip(["되요", "돼요"]));
  doc.schedule({ ...start(["script.md"]), scanned: ["script.md"] });
  await done();
  await delay(60);
  expect(cards()[0]).toMatchObject({ doc: { findingTotal: 1 } });
  expect(cards()[0]!.doc!.fixing).toBeUndefined();
  expect(fix).not.toHaveBeenCalled();
});

it("fixes a scanned file once a merged start knows the bot wrote it", async () => {
  await write({ 49: "계약서는 다음 주에 보내 드리면 되요." });
  generate.mockResolvedValueOnce(slip(["되요", "돼요"]));
  doc.schedule({ ...start(["script.md"]), scanned: ["script.md"] });
  doc.schedule(start(["script.md"]));
  await vi.waitFor(() => expect(fix).toHaveBeenCalledOnce());
});

it("drops a pending check when auto verify is turned off", async () => {
  doc.schedule(start(["script.md"]));
  on = false;
  await delay(100);
  expect(cards()).toHaveLength(0);
  expect(generate).not.toHaveBeenCalled();
});

it("starts no fix when auto verify is turned off during the check", async () => {
  await write({ 49: "계약서는 다음 주에 보내 드리면 되요." });
  generate.mockImplementationOnce(async () => { on = false; return slip(["되요", "돼요"]); });
  doc.schedule(start(["script.md"]));
  await done();
  await delay(60);
  expect(cards()[0]).toMatchObject({ doc: { findingTotal: 1 } });
  expect(cards()[0]!.doc!.fixing).toBeUndefined();
  expect(fix).not.toHaveBeenCalled();
});

it("drops a waiting fix when auto verify is turned off", async () => {
  await write({ 49: "계약서는 다음 주에 보내 드리면 되요." });
  generate.mockImplementationOnce(async () => { busy = true; return slip(["되요", "돼요"]); });
  doc.schedule(start(["script.md"]));
  await done();
  expect(cards()[0]!.doc!.fixing).toBe(true);
  on = false;
  busy = false;
  await vi.waitFor(() => expect(cards()[0]!.doc!.fixing).toBeUndefined());
  await delay(60);
  expect(fix).not.toHaveBeenCalled();
});

it("drops a queued room fix when auto verify is turned off before it dispatched", async () => {
  let ready: (() => Promise<boolean>) | undefined;
  await write({ 49: "계약서는 다음 주에 보내 드리면 되요." });
  generate.mockResolvedValueOnce(slip(["되요", "돼요"]));
  fix.mockImplementationOnce(async (_botId, _threadId, _prompt, _failed, queued) => { ready = queued; return true; });
  doc.schedule(start(["script.md"]));
  await vi.waitFor(() => expect(fix).toHaveBeenCalledOnce());
  on = false;
  expect(await ready!()).toBe(false);
  expect(cards()[0]!.doc!.fixing).toBeUndefined();
});

it("drops a queued room fix when auto verify is turned off while it rereads the file", async () => {
  let ready: (() => Promise<boolean>) | undefined;
  await write({ 49: "계약서는 다음 주에 보내 드리면 되요." });
  generate.mockResolvedValueOnce(slip(["되요", "돼요"]));
  fix.mockImplementationOnce(async (_botId, _threadId, _prompt, _failed, queued) => { ready = queued; return true; });
  doc.schedule(start(["script.md"]));
  await vi.waitFor(() => expect(fix).toHaveBeenCalledOnce());
  const pending = ready!();
  on = false;
  expect(await pending).toBe(false);
  expect(cards()[0]!.doc!.fixing).toBeUndefined();
});

it("hands no fix when auto verify is turned off while it rereads the file", async () => {
  let off = false;
  doc.dispose();
  doc = createVerifyDoc({ store: store as never, instanceFor: () => engine, busy: () => { if (off && !busy) on = false; return busy; }, enabled: () => on, fix, deviceId: () => "device", log, quietMs: 20 });
  await write({ 49: "계약서는 다음 주에 보내 드리면 되요." });
  generate.mockImplementationOnce(async () => { busy = true; return slip(["되요", "돼요"]); });
  doc.schedule(start(["script.md"]));
  await done();
  off = true;
  busy = false;
  await vi.waitFor(() => expect(cards()[0]!.doc!.fixing).toBeUndefined());
  await delay(60);
  expect(fix).not.toHaveBeenCalled();
});

it("drops the fix when the file was deleted while the bot was busy", async () => {
  await write({ 49: "계약서는 다음 주에 보내 드리면 되요." });
  generate.mockImplementationOnce(async () => { busy = true; return slip(["되요", "돼요"]); });
  doc.schedule(start(["script.md"]));
  await done();
  await rm(join(root, "script.md"));
  busy = false;
  await delay(120);
  expect(fix).not.toHaveBeenCalled();
  expect(cards()[0]!.doc!.fixing).toBeUndefined();
});

it("counts only the fix turn's own end, not a user turn that ended first", async () => {
  await write({ 49: "계약서는 다음 주에 보내 드리면 되요." });
  generate.mockResolvedValueOnce(slip(["되요", "돼요"]));
  doc.schedule(start(["script.md"]));
  await vi.waitFor(() => expect(fix).toHaveBeenCalledOnce());
  doc.ended({ threadId: "thread", docFix: doc.fixTurn("bot", "thread", "그 문서 다시 보여줘") });
  await delay(80);
  expect(generate).toHaveBeenCalledOnce();
  expect(cards()[0]!.doc!.fixing).toBe(true);
  fixEnded();
  await vi.waitFor(() => expect(cards()[0]!.doc!.fixing).toBeUndefined());
});

it("drops bot is fixing when the fix turn could not start", async () => {
  await write({ 49: "계약서는 다음 주에 보내 드리면 되요." });
  generate.mockResolvedValueOnce(slip(["되요", "돼요"]));
  fix.mockImplementationOnce(async (_botId, _threadId, _prompt, failed) => { setTimeout(failed, 10); return true; });
  doc.schedule(start(["script.md"]));
  await vi.waitFor(() => expect(fix).toHaveBeenCalledOnce());
  await vi.waitFor(() => expect(cards()[0]!.doc!.fixing).toBeUndefined());
  await vi.waitFor(() => expect(cards()[0]!.replay).toBeDefined());
  expect(cards()[0]!.doc!.fixing).toBeUndefined();
});

it("hands a room's findings to the bot that last wrote the file", async () => {
  await write({ 49: "계약서는 다음 주에 보내 드리면 되요." });
  generate.mockResolvedValueOnce(slip(["되요", "돼요"]));
  doc.schedule(start(["script.md"]));
  await vi.waitFor(() => expect(fix).toHaveBeenCalledOnce());
  await write({ 10: "자료를 검토 했다.", 49: "계약서는 다음 주에 보내 드리면 되요." });
  generate.mockResolvedValueOnce(slip(["검토 했다", "검토했다"]));
  doc.schedule({ ...start(["script.md"]), botId: "scout" });
  await vi.waitFor(() => expect(fix).toHaveBeenCalledTimes(2));
  expect(fix.mock.calls[1]!.slice(0, 2)).toEqual(["scout", "thread"]);
});

it("keeps a file's handed findings when another file is checked in between", async () => {
  await write({ 49: "계약서는 다음 주에 보내 드리면 되요." });
  generate.mockResolvedValueOnce(slip(["되요", "돼요"]));
  doc.schedule(start(["script.md"]));
  await vi.waitFor(() => expect(fix).toHaveBeenCalledOnce());
  doc.fixTurn("bot", "thread", fix.mock.calls[0]![2]);
  await writeFile(join(root, "notes.md"), LINES.map((line, i) => i === 20 ? "자료를 검토 했다." : line).join("\n"));
  generate.mockResolvedValueOnce(slip(["검토 했다", "검토했다"]));
  doc.schedule(start(["notes.md"]));
  await vi.waitFor(() => expect(fix).toHaveBeenCalledTimes(2));
  await write({ 10: "덧붙인 문단입니다.", 49: "계약서는 다음 주에 보내 드리면 되요." });
  generate.mockResolvedValueOnce(slip(["되요", "돼요"]));
  doc.schedule(start(["script.md"]));
  await vi.waitFor(() => expect(generate).toHaveBeenCalledTimes(3));
  await delay(80);
  expect(fix).toHaveBeenCalledTimes(2);
});

it("counts a fix by the flagged spot, not by the same words used elsewhere", async () => {
  await write({ 9: "We will call you when their ready.", 49: "They brought their laptops to the meeting." });
  generate.mockResolvedValueOnce(slip(["their", "they're"]));
  doc.schedule(start(["script.md"]));
  await vi.waitFor(() => expect(fix).toHaveBeenCalledOnce());
  expect(cards()[0]!.doc!.findings).toMatchObject([{ line: 10, quote: "their" }]);
  await write({ 9: "We will call you when they're ready.", 49: "They brought their laptops to the meeting." });
  fixEnded();
  await vi.waitFor(() => expect(cards()[0]).toMatchObject({ status: "completed", fixed: 1, doc: { findingTotal: 0 } }));
});

it("counts a fix by its own words, not by a neighbor fixed beside it", async () => {
  await write({ 49: "We saw teh adress." });
  generate.mockResolvedValueOnce(slip(["teh", "the"], ["adress", "address"]));
  doc.schedule(start(["script.md"]));
  await vi.waitFor(() => expect(fix).toHaveBeenCalledOnce());
  await write({ 49: "We saw the adress." });
  fixEnded();
  await vi.waitFor(() => expect(cards()[0]).toMatchObject({ status: "completed", fixed: 1, doc: { findingTotal: 1, findings: [{ quote: "adress" }], fixedFindings: [{ quote: "teh" }] } }));
});

it("counts a fix by its own words when nothing follows them on the line", async () => {
  await write({ 49: "We saw teh adress" });
  generate.mockResolvedValueOnce(slip(["teh", "the"], ["adress", "address"]));
  doc.schedule(start(["script.md"]));
  await vi.waitFor(() => expect(fix).toHaveBeenCalledOnce());
  await write({ 49: "We saw the adress" });
  fixEnded();
  await vi.waitFor(() => expect(cards()[0]).toMatchObject({ status: "completed", fixed: 1, doc: { findingTotal: 1, findings: [{ quote: "adress" }], fixedFindings: [{ quote: "teh" }] } }));
});

it.each([false, true])("keeps the document card and fix budget after a parallel fix (new slip: %s)", async freshSlip => {
  const auto = createVerifyAuto({
    enabled: () => true, freeMemory: () => 8 * 1024 ** 3, startAuto: async () => {},
    startDocs: doc.schedule, docTurnEnded: doc.ended, log,
  });
  const settle = async (threadId: string, turnId: string, humanId: string, roomThreadId?: string, docFix?: string) => {
    auto.event({ type: "item.completed", itemType: "tool", threadId, turnId, eventId: turnId, provider: "claudeAgent", createdAt: new Date().toISOString(), ok: true, writes: ["script.md"] });
    await auto.settled({ botId: "bot", threadId, turnId, roomThreadId, docFix, roots: [root], startedAt: Date.now(), depth: 0, ok: true, humanId, humanText: "Write a report", reply: "Updated script.md." });
  };
  await write({ 49: "We saw teh adress." });
  generate.mockResolvedValueOnce(slip(["teh", "the"], ["adress", "address"]));
  await settle("run-thread", "answer", "human", "thread");
  await vi.waitFor(() => expect(fix).toHaveBeenCalledOnce());

  const docFix = doc.fixTurn("bot", "thread", fix.mock.calls[0]![2]);
  expect(docFix).toBeDefined();
  await write({ 49: freshSlip ? "We recieved the address." : "We saw the adress." });
  generate.mockResolvedValue(slip(freshSlip ? ["recieved", "received"] : ["adress", "address"]));
  await settle("thread", "fix", "newer-human", undefined, docFix);
  await writeFile(join(root, "queue-marker.md"), LINES.join("\n"));
  doc.schedule({ ...start(["queue-marker.md"]), threadId: "other-thread" });
  await vi.waitFor(() => expect(generate).toHaveBeenCalledWith(expect.stringContaining("Excerpt of queue-marker.md"), expect.anything()));
  expect(cards()[0]).toMatchObject({ fixed: freshSlip ? 2 : 1, doc: { findingTotal: 1 } });
  expect(cards()).toHaveLength(1);
  if (freshSlip) await vi.waitFor(() => expect(fix).toHaveBeenCalledTimes(2));
  else expect(fix).toHaveBeenCalledOnce();
});

it("counts a fix when the same words stay right elsewhere beside the same neighbors", async () => {
  await write({ 48: "We saw teh cat.", 49: "We saw teh [sic] in the transcript." });
  generate.mockResolvedValueOnce(slip(["teh", "the"]));
  doc.schedule(start(["script.md"]));
  await vi.waitFor(() => expect(fix).toHaveBeenCalledOnce());
  expect(cards()[0]!.doc!.findings).toMatchObject([{ line: 49, quote: "teh" }]);
  await write({ 48: "We saw the cat.", 49: "We saw teh [sic] in the transcript." });
  fixEnded();
  await vi.waitFor(() => expect(cards()[0]).toMatchObject({ status: "completed", fixed: 1, doc: { findingTotal: 0, fixedFindings: [{ quote: "teh" }] } }));
});

it("stops after two fix rounds for one user turn, even when each fix leaves a new slip", async () => {
  const rounds: [Record<number, string>, string, string][] = [
    [{ 49: "계약서는 다음 주에 보내 드리면 되요." }, "되요", "돼요"],
    [{ 20: "자료를 검토 했다." }, "검토 했다", "검토했다"],
    [{ 30: "다음주에 다시 만나요." }, "다음주", "다음 주"],
  ];
  await write(rounds[0]![0]);
  generate.mockResolvedValueOnce(slip([rounds[0]![1], rounds[0]![2]]));
  doc.schedule(start(["script.md"]));
  for (const [i, [edits, quote, to]] of rounds.slice(1).entries()) {
    await vi.waitFor(() => expect(fix).toHaveBeenCalledTimes(i + 1));
    await write(edits);
    generate.mockResolvedValueOnce(slip([quote, to]));
    fixEnded();
  }
  await vi.waitFor(() => expect(cards()[0]).toMatchObject({ status: "completed", fixed: 2, doc: { findingTotal: 1 } }));
  await delay(80);
  expect(fix).toHaveBeenCalledTimes(2);
  expect(cards()).toHaveLength(1);
  expect(cards()[0]!.doc!.fixing).toBeUndefined();
});

it("counts nothing fixed and checks again after the name and date comparison failed", async () => {
  const long = Array.from({ length: 900 }, (_, i) => `${i + 1}번째 문단입니다. 오늘 회의에서 정한 내용을 차례로 적어 둡니다.`);
  long[5] = "김민서 씨가 계약서를 보냈다.";
  await writeFile(join(root, "script.md"), long.join("\n"));
  let merges = 0;
  generate.mockImplementation(async prompt => {
    if (!prompt.startsWith("These names and dates")) return JSON.stringify({ findings: [], names: [], dates: [{ date: "2024. 3. 15.", what: "contract signed" }, { date: "2024. 6. 10.", what: "reminder sent" }] });
    if (++merges > 1) throw new Error("timed out");
    return JSON.stringify({ findings: [{ kind: "names", quote: "김민서", fix: "김민수", note: "two spellings" }] });
  });
  doc.schedule(start(["script.md"]));
  await done();
  expect(cards()[0]!.doc!.findingTotal).toBe(1);
  long[800] += " 덧붙임.";
  await writeFile(join(root, "script.md"), long.join("\n"));
  doc.schedule(start(["script.md"], "second"));
  await vi.waitFor(() => expect(cards()).toHaveLength(2));
  await done();
  expect(cards()[1]!.fixed).toBeUndefined();
  doc.schedule(start(["script.md"], "third"));
  await vi.waitFor(() => expect(cards()).toHaveLength(3));
});

it("handles tens of thousands of findings in linear time", async () => {
  await writeFile(join(root, "script.md"), "제2조\n".repeat(40_000));
  const started = performance.now();
  doc.schedule(start(["script.md"]));
  await done();
  expect(cards()[0]!.doc!.findingTotal).toBeGreaterThan(30_000);
  expect(performance.now() - started).toBeLessThan(3_000);
});

it("shows a name slip only after the comparison call confirms it", async () => {
  const lines = [...LINES];
  for (const i of [3, 9, 15, 21, 27, 33]) lines[i] = "준호: 가자, 늦겠어.";
  lines[40] = "준오: 나중에 하자.";
  await writeFile(join(root, "script.md"), lines.join("\n"));
  const merges: string[] = [];
  generate.mockImplementation(async prompt => {
    if (!prompt.startsWith("These names and dates")) return JSON.stringify({ findings: [], names: ["준호", "준오"], dates: [] });
    merges.push(prompt);
    return JSON.stringify({ findings: merges.length > 1 ? [{ kind: "names", quote: "준오", fix: "준호", note: "typo" }] : [] });
  });
  doc.schedule(start(["script.md"]));
  await vi.waitFor(() => expect(merges).toHaveLength(1));
  expect(merges[0]).toContain("준오: 나중에 하자.");
  await writeFile(join(root, "script.md"), [...lines, "덧붙인 줄이에요."].join("\n"));
  doc.schedule(start(["script.md"]));
  await done();
  expect(cards()).toHaveLength(1);
  expect(cards()[0]!.doc!.findings).toEqual([{ kind: "names", line: 41, page: 1, quote: "준오", fix: "준호", note: "다른 곳은 준호 (6번)" }]);
});

it("keeps a date slip the comparison confirms, whatever kind or order it writes", async () => {
  const lines = [...LINES];
  lines[10] = "계약은 2024. 3. 15. 체결되었다.";
  lines[30] = "2024. 3. 25. 체결된 계약에 따라 지급하라.";
  await writeFile(join(root, "script.md"), lines.join("\n"));
  generate.mockImplementation(async prompt => JSON.stringify(prompt.startsWith("These names and dates")
    ? { findings: [{ kind: "events", quote: "2024. 3. 15.", fix: "2024. 3. 25.", note: "same contract" }] }
    : { findings: [], names: [], dates: [{ date: "2024. 3. 15.", what: "supply contract signed" }, { date: "2024. 3. 25.", what: "supply contract signed" }] }));
  doc.schedule(start(["script.md"]));
  await done();
  expect(cards()[0]!.doc!.findings).toEqual([{ kind: "names", line: 31, page: 1, quote: "2024. 3. 25.", fix: "2024. 3. 15.", note: "같은 일, 다른 날짜" }]);
});

it("shows names and dates as not checked when the comparison reply is not JSON, and checks again", async () => {
  const long = Array.from({ length: 900 }, (_, i) => `${i + 1}번째 문단입니다. 오늘 회의에서 정한 내용을 차례로 적어 둡니다.`);
  await writeFile(join(root, "script.md"), long.join("\n"));
  generate.mockImplementation(async prompt => prompt.startsWith("These names and dates") ? "I could not compare these." : JSON.stringify({ findings: [], names: [], dates: [{ date: "2024. 3. 15.", what: "contract signed" }, { date: "2024. 6. 10.", what: "reminder sent" }] }));
  doc.schedule(start(["script.md"]));
  await done();
  expect(cards()[0]!.doc!.uncompared).toBe(true);
  doc.schedule(start(["script.md"]));
  await vi.waitFor(() => expect(cards()).toHaveLength(2));
});

it("keeps secrets out of the replay, like the card", async () => {
  const lines = [...LINES];
  lines[9] = "export DATABASE_PASSWORD=hunter2hunter2";
  await writeFile(join(root, "script.md"), lines.join("\n"));
  generate.mockResolvedValueOnce(JSON.stringify({ findings: [{ kind: "spelling", quote: "DATABASE_PASSWORD=hunter2hunter2", fix: "DATABASE_PASSWORD=hunter2hunter3" }], names: [], dates: [] }));
  doc.schedule(start(["script.md"]));
  await vi.waitFor(() => expect(cards()[0]?.replay?.at(-1)).toBe(cards()[0]!.runId), { timeout: 5_000 });
  const replay = (await readReplay("thread", cards()[0]!.runId))!.toString();
  expect(replay).toContain("doc-finding");
  expect(replay).not.toContain("hunter2");
});

it("stores the replay on the card, so a reloaded chat can watch it", async () => {
  slipped();
  doc.schedule(start(["script.md"]));
  await done();
  await vi.waitFor(() => expect(cards().at(-1)!.replay?.at(-1)).toBe(cards().at(-1)!.runId), { timeout: 5_000 });
});

it("lets a newer edit replace a running check", async () => {
  generate.mockImplementationOnce((_prompt, opts) => new Promise((_resolve, reject) => opts?.signal?.addEventListener("abort", () => reject(new Error("aborted")))));
  slipped();
  doc.schedule(start(["script.md"]));
  await vi.waitFor(() => expect(generate).toHaveBeenCalledOnce());
  await writeFile(join(root, "script.md"), [...LINES, "마지막 문단을 덧붙였어요."].join("\n"));
  doc.schedule(start(["script.md"]));
  await done();
  expect(cards()).toHaveLength(1);
  expect(cards()[0]!.doc!.lines).toBe(61);
});

it("does nothing when the bot has no text engine", async () => {
  engine = null;
  doc.schedule(start(["script.md"]));
  await vi.waitFor(() => expect(log).toHaveBeenCalledWith(expect.stringContaining("no text engine")));
  expect(cards()).toHaveLength(0);
});
