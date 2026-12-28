// @vitest-environment happy-dom
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { readBody } from "../../server/http-helpers";
import { createLiveCallRoutes, LIVE_CALL_FILE } from "../../server/live-call";
import { OneCall } from "../../server/one-call";
import { Store } from "../../server/store";
import { LiveCall, type CallAudioPort } from "@/lib/live-call/controller";
import type { LiveEngine, LiveEvents } from "@/lib/live-call/engine";
import { post } from "./LiveCallBar";

const dirs: string[] = [];
beforeEach(() => vi.spyOn(console, "error").mockImplementation(() => {}));
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const audio: CallAudioPort = {
  playing: false, async capture() {}, stopMic() {}, async heal() { return true; }, play() {}, endTurn() {}, tune() {}, flush() {}, close() {}, boop() {},
  heardShare: () => 0.5, micLevel: () => 0, onIdle: () => {}, onStart: () => {},
};

/** A call on the real page code and the real server, with a browser between that holds 64 KB of keepalive requests at most. */
async function hangingServer(start = true) {
  const dir = mkdtempSync(join(tmpdir(), "call-hang-"));
  dirs.push(dir);
  const store = new Store(() => ({ instanceId: "test", model: "test" }));
  const bot = store.createBot({ name: "Juno" }, { seedMessages: false });
  const routes = createLiveCallRoutes({
    cfg: { gemini: { apiKey: "AIzaTEST-not-a-real-key-0123456789" } }, store, dataDir: dir, calls: new OneCall(() => {}),
    fetch: async () => Response.json({ name: "auth_tokens/abc123" }), taskPacket: () => null,
  });
  const orders: string[] = [];
  const serve = async (path: string, text: string) => {
    const route = path.split("/").at(-1)!;
    if (route === "messages") {
      const body = await readBody(Readable.from([text]) as never);
      if (body.said) routes.said(bot, bot.threadId, body.said);
      orders.push(body.text);
      return Response.json({ ok: true }, { status: 202 });
    }
    let status = 0, raw = "";
    const res = { writeHead: (code: number) => { status = code; }, setHeader() {}, end: (answer: string) => { raw = answer; } };
    // SAFETY: the route reads the body and writes one answer, nothing else of either.
    await routes(Readable.from([text]) as never, res as never, ["", bot.id, route] as never);
    return new Response(raw, { status });
  };
  let hangs = false, underWay = 0;
  const held: { path: string; keepalive: boolean; answer: () => void }[] = [];
  vi.stubGlobal("fetch", async (path: string, init: RequestInit) => {
    const text = String(init.body), keepalive = init.keepalive === true, bytes = keepalive ? new TextEncoder().encode(text).length : 0;
    if (underWay + bytes > 64 * 1024) throw new TypeError("Failed to fetch");
    underWay += bytes;
    if (hangs) await new Promise<void>((resolve) => { held.push({ path, keepalive, answer: resolve }); });
    const answer = await serve(path, text).catch(error => {
      if (error.status !== 413) throw error;
      return Response.json({}, { status: 413 });
    });
    underWay -= bytes;
    return answer;
  });
  let events!: LiveEvents;
  const engine: LiveEngine = { connect(_session, given) { events = given; }, sendAudio() {}, audioPaused() {}, sendText() {}, sendContext() {}, sendToolResult() {}, close() {} };
  const call = new LiveCall({ botId: bot.id, botName: "Juno", device: "phone", engine: () => engine, audio, post });
  if (start) {
    await call.start();
    events.ready();
    events.turnDone();
    hangs = true;
  }
  return {
    call, orders, bot,
    say(heard: string, said: string) { events.heard(heard); events.answering(); events.said(said); events.turnDone(); },
    order(text: string) { events.toolCall([{ id: "t1", name: "propose_work", args: { order: text } }]); },
    waiting: (route: string) => held.some(({ path }) => path.endsWith(route)),
    /** What a closed page had under way without keepalive never arrives. */
    back(closed: boolean) {
      hangs = false;
      for (const request of held.splice(0)) if (!closed || request.keepalive) request.answer();
    },
    rows: () => store.activePath(bot.threadId).filter((row) => row.call).map((row) => row.text),
    ends: () => { try { return readFileSync(join(dir, LIVE_CALL_FILE), "utf8").trim().split("\n").length; } catch { return 0; } },
  };
}

it.each(["call/lines", "call/end", "messages", "recording"])("keeps more than a megabyte of offline lines in order through %s", async route => {
  const s = await hangingServer(false);
  const { id, threadId } = s.bot;
  const callId = "c-0123456789ab";
  const lines = Array.from({ length: 105 }, (_, i) => ({
    id: `line-${i}`, who: i % 2 ? "user" : "voice", text: `${i} ${'가"나'.repeat(1300)}`, at: i + 1,
  }));
  if (route === "recording") {
    lines[51] = { id: "first", who: "user", text: "Yes.", at: 52 };
    lines[52] = { id: "second", who: "user", text: "Yes.", at: 52 };
  }
  const said = { callId, lines };
  const order = lines.slice(-96).map(line => line.text).join(" ");
  const body = route === "messages" ? { text: order, said } : route === "call/end" ? { callId, stats: { ms: 2000 }, said }
    : route === "recording" ? { ...said, recordOnly: true, ms: 2000 } : said;
  const path = `/api/bots/${id}/${route === "recording" ? "call/lines" : route}`;
  const result = await post(path, { threadId, ...body });
  expect(result.status).toBe(route === "messages" ? 202 : 200);
  expect(s.orders).toEqual(route === "messages" ? [order] : []);
  expect(s.ends()).toBe(route === "call/end" ? 1 : 0);
  expect(s.rows()).toEqual(lines.map(line => line.text));
  const saved = new Store(() => ({ instanceId: "test", model: "test" })).activePath(threadId);
  expect(saved.map(row => [row.call?.line, row.text])).toEqual(lines.map(line => [line.id, line.text]));
  if (route === "recording") expect(saved[0]?.call).toMatchObject({ notice: true, ms: 2000 });
});

it.each(["the person presses End", "the page closes"])("a call whose server hangs keeps every line once and ends when %s", async (how) => {
  const s = await hangingServer();
  const spoken = Array.from({ length: 20 }, (_, n) => [`My notebook number ${n} lies on the kitchen table next to the window and the blue lamp.`, `Got it, number ${n} lies on the kitchen table next to the window and the lamp.`]);
  for (const [heard, said] of spoken) s.say(heard!, said!);
  const closed = how === "the page closes";
  if (closed) window.dispatchEvent(new Event("pagehide"));
  else s.call.end();
  s.back(closed);
  await vi.waitFor(() => expect(s.ends()).toBe(1));
  expect(s.rows()).toEqual(spoken.flat());
});

it("the order said last reaches the bot once when the page closes on a server that hangs", async () => {
  const s = await hangingServer();
  for (let n = 0; n < 20; n++) s.say(`My notebook number ${n} lies on the kitchen table next to the window and the blue lamp.`, `Got it, number ${n} lies on the kitchen table next to the window and the lamp.`);
  s.order("Change the memo to blue.");
  void s.call.answer(true);
  await vi.waitFor(() => expect(s.waiting("/messages")).toBe(true));
  window.dispatchEvent(new Event("pagehide"));
  s.back(true);
  await vi.waitFor(() => expect(s.ends()).toBe(1));
  expect(s.orders).toEqual(["Change the memo to blue."]);
  expect(s.rows()).toHaveLength(40);
});
