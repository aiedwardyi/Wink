import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { DATA_DIR } from "../config.ts";
import { SERVER_TIMEOUTS } from "../early-listen.ts";
import { json } from "../http-helpers.ts";
import { relayVerdict } from "../phone-auth.ts";
import { closeMessageDb, replaceThread } from "../message-db.ts";
import { Store, type Message } from "../store.ts";
import { addPerson, appendRoomEntry, closeRoomsDb, createRoom, roomTranslations } from "./db.ts";
import { addJoinedEntries, closeJoinedDb, joinedTranslations, resetJoined, saveJoined, setJoinedState } from "./joined.ts";
import { createPeopleOnlyRoom } from "./people-only.ts";
import { addTeamBot } from "./team-bots.ts";
import { protectTranslationNames } from "./translation-names.ts";

const { save: saveRoomTranslation } = roomTranslations;
const { save: saveJoinedTranslation } = joinedTranslations;
const roomTranslation = (...key: Parameters<typeof roomTranslations.saved>) => roomTranslations.saved(...key)?.text;
const joinedTranslation = (...key: Parameters<typeof joinedTranslations.saved>) => joinedTranslations.saved(...key)?.text;
const modulePath = "./translate.ts";
const translate = existsSync(join(import.meta.dirname, modulePath)) ? await import(modulePath) : null;
const generateText = vi.fn(async (..._args: unknown[]) => "The launch is ready.");
const groups: Array<{ hosted: { roomId: string }; memberIds: string[]; threadId?: string }> = [];
const bots = ["법률", "법률 · 강아지", "비서실장", "Share of Model Chief of Staff", "Wink", "RAG", "Python", "커맨더", "디자인", "Nova-7", "계약", "지원", "계약 · 이보라", "총무실장"].map((name, i) => ({ id: `bot-${i}`, name, color: "blue" }));
const messages = new Map<string, Message[]>();
const instances = [{ driverKind: "claudeAgent", enabled: true, generateText }];
let server: Server;
let base: string;
let roomId: string;
let entryId: string;
let key = "";

interface Sample { kind: string; nonce: string; people: string[]; source: string; answer: string }
// SAFETY: the fixture is checked in beside these tests and every row has these fields.
const samples = JSON.parse(readFileSync(join(import.meta.dirname, "../testing/fixtures/translate-samples.json"), "utf8")) as { tagged: Sample[]; respelled: Omit<Sample, "kind" | "nonce"> };
const sample = (kind: string) => samples.tagged.find((row) => row.kind === kind)!;
const plain = (text: string) => text.replace(/<\/?name_[^>]+>/g, "");
/** The sample's answer as the AI would give it to this ask, whose tags carry their own nonce. */
const answering = (row: Sample) => async (...args: unknown[]) => row.answer.replaceAll(row.nonce, /name_([a-f0-9]{16})_/.exec(String(args[0]))?.[1] ?? row.nonce);

beforeAll(async () => {
  mkdirSync(DATA_DIR, { recursive: true });
  server = createServer(async (req, res) => {
    if (await translate?.translateRoute(req, res, req.method!, req.url!, {
      store: { groups, bot: (id: string) => bots.find((bot) => bot.id === id), row: (threadId: string, id: string) => messages.get(threadId)?.find((message) => message.id === id) }, instances, key, hostName: "Edward",
    })) return;
    json(res, 404, { error: "not found" });
  });
  Object.assign(server, SERVER_TIMEOUTS); // as in the app: the default closes after 5 s, under the next fetch once a busy test took longer
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

beforeEach(() => {
  generateText.mockReset().mockResolvedValue("The launch is ready.");
  instances.length = 1;
  instances[0]!.enabled = true;
  key = "";
  messages.clear();
  roomId = createPeopleOnlyRoom("Private room title").id;
  groups.push({ hosted: { roomId }, memberIds: [] });
  entryId = appendRoomEntry(roomId, { author: { kind: "person", id: "p1", name: "Private name" }, text: "출시 준비 끝났어요." }).id;
});

afterEach(() => { closeRoomsDb(); closeJoinedDb(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
afterAll(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); });

async function call(path: string, lang: unknown = "en", bot = false) {
  const response = await fetch(`${base}${path}`, {
    method: "POST", headers: { "content-type": "application/json", ...(bot ? { authorization: "Bearer bot" } : {}) }, body: JSON.stringify({ lang }),
  });
  return { status: response.status, body: await response.json() };
}

const hostPath = () => `/api/rooms/${roomId}/entries/${entryId}/translate`;
const joinedPath = () => `/api/joined/rooms/${roomId}/entries/${entryId}/translate`;

function joinRoom() {
  saveJoined(roomId, "unreachable.example", { id: "me", name: "Viewer" }, "private-guest-key");
  addJoinedEntries(roomId, [{ seq: 1, id: entryId, at: Date.now(), author: { kind: "host", id: "host", name: "Private host" }, text: "출시 준비 끝났어요." }]);
}

describe("room translation", () => {
  it("translates each hosted bubble independently without a committed entry link", async () => {
    groups.find((group) => group.hosted.roomId === roomId)!.threadId = "held-thread";
    const first: Message = { id: "first", role: "bot", kind: "text", at: Date.now(), text: "준비를 모두 마쳤어요.", from: { botId: "b1", name: "Rando", color: "blue" } };
    messages.set("held-thread", [first, { ...first, id: "last", text: "For Eddie: ready.", roomEntryId: entryId }]);
    const path = `/api/rooms/${roomId}/entries/m-first/translate`;
    expect((await call(path)).status).toBe(200);
    expect(String(generateText.mock.calls[0]?.[0])).toContain(first.text);
    expect(String(generateText.mock.calls[0]?.[0])).not.toContain("For Eddie");
    closeRoomsDb();
    expect((await call(path)).status).toBe(200);
    expect(generateText).toHaveBeenCalledTimes(1);
    first.text = "내용을 수정했어요.";
    generateText.mockResolvedValue("The content has changed.");
    expect((await call(path)).body).toEqual({ text: "The content has changed." });
    expect(generateText).toHaveBeenCalledTimes(2);
  });

  it("translates the live rows of two bots answering at once, each once and with its own words", async () => {
    groups.find((group) => group.hosted.roomId === roomId)!.threadId = "held-thread";
    const row = (id: string, botId: string, text: string, more: Partial<Message> = {}): Message => ({ id, role: "bot", kind: "text", at: Date.now(), text, from: { botId, name: botId, color: "blue" }, ...more });
    messages.set("held-thread", [row("film", "b1", "영상을 자르고 있어요."), row("cover", "b2", "그림을 그렸어요.", { roomReplyId: "r1" })]);
    generateText.mockImplementation(async (...args: unknown[]) => String(args[0]).includes("영상") ? "Cutting the film." : "The picture is drawn.");
    const ask = (id: string) => call(`/api/rooms/${roomId}/entries/m-${id}/translate`);
    const [film, cover, again] = await Promise.all([ask("film"), ask("cover"), ask("film")]);
    expect([film!.body, cover!.body, again!.body]).toEqual([{ text: "Cutting the film." }, { text: "The picture is drawn." }, { text: "Cutting the film." }]);
    expect(generateText).toHaveBeenCalledTimes(2);
  });

  it("keeps local bubble lookup inside the held room", async () => {
    groups.find((group) => group.hosted.roomId === roomId)!.threadId = "held-thread";
    const bot: Message = { id: "private", role: "bot", kind: "text", at: Date.now(), text: "비공개 대화", from: { botId: "b1", name: "Rando", color: "blue" } };
    messages.set("private-thread", [bot]);
    const path = `/api/rooms/${roomId}/entries/m-private/translate`;
    expect((await call(path)).status).toBe(404);
    messages.set("held-thread", [{ ...bot, role: "user" }]);
    expect((await call(path)).status).toBe(404);
    messages.set("held-thread", [bot]);
    joinRoom();
    expect((await call(path.replace("/api/rooms/", "/api/joined/rooms/"))).status).toBe(404);
    expect(generateText).not.toHaveBeenCalled();
  });

  it.each([false, true])("restores romanized member names and replaces legacy cache: joined=%s", async (joined) => {
    addPerson(roomId, "이서연", []);
    addPerson(roomId, "Unmentioned Person", []);
    entryId = appendRoomEntry(roomId, { author: { kind: "person", id: "p1", name: "Mina" }, text: "이서연님, 준비됐어요." }).id;
    if (joined) {
      joinRoom();
      resetJoined(roomId);
      setJoinedState(roomId, { version: 1, roomName: "Private title", instructions: "", host: "Host", me: { id: "me", name: "Viewer" }, people: [{ id: "p2", name: "이서연" }, { id: "p3", name: "Unmentioned Person" }], bots: [] });
      addJoinedEntries(roomId, [{ seq: 1, id: entryId, at: Date.now(), author: { kind: "host", id: "host", name: "Host" }, text: "이서연님, 준비됐어요." }]);
    }
    (joined ? saveJoinedTranslation : saveRoomTranslation)(roomId, entryId, "en", "Lee Seoyeon, ready.");
    generateText.mockImplementation(async (...args: unknown[]) => {
      const prompt = String(args[0]);
      const name = prompt.match(/<name_[a-f0-9]+_\d+>이서연<\/name_[^>]+>/)?.[0] ?? "이서연";
      return `${name.replace("이서연", "Lee Seoyeon")}, ready.`;
    });
    const path = joined ? joinedPath() : hostPath();
    expect(await call(path)).toEqual({ status: 200, body: { text: "이서연, ready." } });
    const prompt = String(generateText.mock.calls[0]?.[0]);
    expect(prompt).toContain("Never translate, transliterate or romanize people's names");
    expect(prompt).not.toContain("Unmentioned Person");
    expect(prompt).not.toContain("Private title");
    closeRoomsDb();
    closeJoinedDb();
    expect((await call(path)).body).toEqual({ text: "이서연, ready." });
    expect(generateText).toHaveBeenCalledTimes(1);
  });

  it("rejects lost name markers and retries without caching altered names", async () => {
    entryId = appendRoomEntry(roomId, { author: { kind: "person", id: "p1", name: "이서연" }, text: "이서연입니다." }).id;
    generateText.mockResolvedValue("I am Lee Seoyeon.");
    expect(await call(hostPath())).toEqual({ status: 502, body: { error: "translation failed" } });
    generateText.mockImplementation(async (...args: unknown[]) => `I am ${String(args[0]).match(/<message>\n([\s\S]*)입니다\.\n<\/message>/)![1]!}.`);
    expect((await call(hostPath())).body).toEqual({ text: "I am 이서연." });
    expect(generateText).toHaveBeenCalledTimes(3);
  });

  it("restores repeated and overlapping names without changing mentions or suffixes", async () => {
    addPerson(roomId, "서연", []);
    addPerson(roomId, "Mina Park", []);
    const text = "@이서연님, 서연, Mina Park, 이서연.";
    entryId = appendRoomEntry(roomId, { author: { kind: "person", id: "p1", name: "이서연" }, text }).id;
    generateText.mockImplementation(async (...args: unknown[]) => String(args[0]).match(/<message>\n([\s\S]*)\n<\/message>/)![1]!
      .replaceAll("이서연", "Lee Seoyeon").replaceAll("서연", "Seoyeon").replaceAll("Mina Park", "박민아"));
    expect((await call(hostPath())).body).toEqual({ text });
  });

  it("protects the host name supplied by the viewer's profile", async () => {
    entryId = appendRoomEntry(roomId, { author: { kind: "person", id: "p1", name: "Mina" }, text: "Edward, 감사합니다." }).id;
    generateText.mockImplementation(async (...args: unknown[]) => String(args[0]).match(/<message>\n([\s\S]*)\n<\/message>/)![1]!.replace("Edward", "에드워드").replace("감사합니다", "thank you"));
    expect((await call(hostPath())).body).toEqual({ text: "Edward, thank you." });
  });

  it("translates a host's held teammate line", async () => {
    expect(await call(hostPath())).toEqual({ status: 200, body: { text: "The launch is ready." } });
  });

  it("shares one generation across simultaneous taps, reload and phone, per language", async () => {
    generateText.mockImplementation(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); return "Ready"; });
    const replies = await Promise.all([call(hostPath()), call(hostPath())]);
    expect(replies.map((reply) => reply.status)).toEqual([200, 200]);
    closeRoomsDb();
    expect((await call(hostPath())).body).toEqual({ text: "Ready" });
    expect(generateText).toHaveBeenCalledTimes(1);
    expect((await call(hostPath(), "ko")).status).toBe(200);
    expect(generateText).toHaveBeenCalledTimes(2);
  });

  it("translates a joined line locally and keeps it across reload and a file delete reset", async () => {
    joinRoom();
    expect((await call(joinedPath())).status).toBe(200);
    closeJoinedDb();
    expect((await call(joinedPath())).status).toBe(200);
    expect(generateText).toHaveBeenCalledTimes(1);
    resetJoined(roomId);
    expect((await call(joinedPath())).status).toBe(404);
    addJoinedEntries(roomId, [{ seq: 1, id: entryId, at: Date.now(), author: { kind: "host", id: "host", name: "Private host" }, text: "출시 준비 끝났어요." }]);
    expect((await call(joinedPath())).status).toBe(200);
    expect(generateText).toHaveBeenCalledTimes(1);
  });

  it("translates a teammate line in a shared bot group", async () => {
    roomId = createRoom("Shared group").id;
    groups.push({ hosted: { roomId }, memberIds: ["bot-1"] });
    entryId = appendRoomEntry(roomId, { author: { kind: "person", id: "p1", name: "Mina" }, text: "출시 준비 끝났어요." }).id;
    expect(await call(hostPath())).toEqual({ status: 200, body: { text: "The launch is ready." } });
  });

  it.each([false, true])("translates host and teammate bot entries locally: joined=%s", async (joined) => {
    roomId = createRoom("Shared group").id;
    groups.push({ hosted: { roomId }, memberIds: ["bot-1"] });
    if (joined) saveJoined(roomId, "unreachable.example", { id: "me", name: "Viewer" }, "private-guest-key");
    for (const owner of [undefined, "me", "p1"]) {
      const entry = appendRoomEntry(roomId, { author: { kind: "bot", id: "bot-1", name: "Rando", ...(owner ? { owner } : {}) }, text: "출시 준비를 모두 마쳤어요. (For Eddie: ready)" });
      entryId = entry.id;
      if (joined) addJoinedEntries(roomId, [entry]);
      const path = joined ? joinedPath() : hostPath();
      expect(await call(path)).toEqual({ status: 200, body: { text: "The launch is ready." } });
      closeRoomsDb();
      closeJoinedDb();
      expect((await call(path)).status).toBe(200);
    }
    expect(generateText).toHaveBeenCalledTimes(3);
  });

  it("sends only the selected line and uses an isolated text call", async () => {
    appendRoomEntry(roomId, { author: { kind: "person", id: "p2", name: "Another name" }, text: "Another private line" });
    expect((await call(hostPath())).status).toBe(200);
    expect(generateText).toHaveBeenCalledWith(
      "Translate the chat message between the <message> tags into English. Reply with only the translation. Keep names, @mentions, code, links, numbers, emoji and line breaks as they are. Never translate, transliterate or romanize people's names. Copy each name_ element exactly once with its tags and enclosed name unchanged.\n<message>\n출시 준비 끝났어요.\n</message>",
      expect.objectContaining({ timeoutMs: 30_000, lean: true, ephemeral: true, signal: expect.any(AbortSignal) }),
    );
  });

  it("translates for the user's own bot on both routes", async () => {
    joinRoom();
    for (const path of [hostPath(), joinedPath()]) expect(await call(path, "en", true)).toEqual({ status: 200, body: { text: "The launch is ready." } });
    expect(generateText).toHaveBeenCalled();
  });

  it("refuses invalid languages, foreign entries and own host lines", async () => {
    expect((await call(hostPath(), "ja")).status).toBe(400);
    expect((await call(hostPath().replace(entryId, "foreign"))).status).toBe(404);
    entryId = appendRoomEntry(roomId, { author: { kind: "host", id: "host", name: "Me" }, text: "Own line" }).id;
    expect((await call(hostPath())).status).toBe(404);
    expect(generateText).not.toHaveBeenCalled();
  });

  it("reports no engine and never generates", async () => {
    instances[0]!.enabled = false;
    const response = await fetch(`${base}/api/rooms/${roomId}/translate`);
    expect(await response.json()).toEqual({ available: false });
    expect((await call(hostPath())).status).toBe(503);
    expect(generateText).not.toHaveBeenCalled();
  });

  it("retries failures without saving an empty or failed result", async () => {
    generateText.mockRejectedValueOnce(new Error("private provider detail"));
    expect(await call(hostPath())).toEqual({ status: 502, body: { error: "translation failed" } });
    expect((await call(hostPath())).status).toBe(200);
    expect(generateText).toHaveBeenCalledTimes(2);
  });

  it("runs at most two distinct lines at once across both databases", async () => {
    joinRoom();
    const second = appendRoomEntry(roomId, { author: { kind: "person", id: "p1", name: "Mina" }, text: "다음 메시지" });
    let active = 0;
    let peak = 0;
    generateText.mockImplementation(async () => {
      peak = Math.max(peak, ++active);
      await new Promise((resolve) => setTimeout(resolve, 40));
      active--;
      return "Ready";
    });
    const replies = await Promise.all([call(hostPath()), call(joinedPath()), call(hostPath().replace(entryId, second.id)), call(hostPath(), "ko")]);
    expect(replies.map((reply) => reply.status)).toEqual([200, 200, 200, 200]);
    expect(peak).toBe(2);
    expect(generateText).toHaveBeenCalledTimes(4);
  });

  it("does not restore a joined translation after its local copy is reset", async () => {
    joinRoom();
    let release!: (text: string) => void;
    generateText.mockImplementation(() => new Promise((resolve) => { release = resolve; }));
    const pending = call(joinedPath());
    await vi.waitFor(() => expect(generateText).toHaveBeenCalledTimes(1));
    resetJoined(roomId);
    release("Ready");
    expect((await pending).status).toBe(404);
    joinRoom();
    generateText.mockResolvedValue("Fresh");
    expect((await call(joinedPath())).body).toEqual({ text: "Fresh" });
    expect(generateText).toHaveBeenCalledTimes(2);
  });

  it("aborts at thirty seconds and permits a fresh retry", async () => {
    const original = globalThis.setTimeout;
    let expire: (() => void) | undefined;
    const timer = vi.spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => void, ms?: number, ...args: unknown[]) => {
      if (ms === 30_000) expire = callback;
      return Reflect.apply(original, globalThis, [callback, ms, ...args]);
    }) as typeof setTimeout);
    generateText.mockImplementation((...args: unknown[]) => new Promise((_resolve, reject) => {
      const signal = (args[1] as { signal: AbortSignal }).signal;
      signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    }));
    try {
      const pending = call(hostPath());
      await vi.waitFor(() => expect(generateText).toHaveBeenCalledTimes(1));
      expect(expire).toBeTypeOf("function");
      expire!();
      expect(await pending).toEqual({ status: 502, body: { error: "translation failed" } });
      generateText.mockResolvedValue("Retry ready");
      expect((await call(hostPath())).body).toEqual({ text: "Retry ready" });
    } finally { timer.mockRestore(); }
  });

  it("reaches the phone session check on the relay for both routes", () => {
    for (const url of [hostPath(), joinedPath()]) {
      expect(relayVerdict({ method: "POST", url, rawHeaders: ["host", "pc.wink.test", "origin", "https://pc.wink.test"] }, "pc.wink.test").kind).toBe("app");
    }
    for (const method of ["POST", "PUT"]) for (const url of [hostPath(), `/api/rooms/${roomId}/translate`, `/api/joined/rooms/${roomId}/translate`]) {
      expect(relayVerdict({ method, url, rawHeaders: ["host", "pc.wink.test", "origin", "https://pc.wink.test"] }, "pc.wink.test").kind).toBe("app");
    }
  });

  it("mounts before catch-all room routes, bots included", () => {
    const source = readFileSync(join(import.meta.dirname, "../index.ts"), "utf8");
    const start = source.indexOf("await translateRoute(");
    expect(start).toBeGreaterThan(0);
    expect(start).toBeLessThan(source.indexOf("await joinedFileRoute("));
    expect(source.slice(start, source.indexOf("\n", start))).not.toContain("botCaller");
  });
});

describe.each([false, true])("translations that stay and come by themselves: joined=%s", (joined) => {
  const room = () => `/api/${joined ? "joined/" : ""}rooms/${roomId}`;
  const send = async (method: string, path: string, body?: { lang?: string; ids?: string | string[]; auto?: boolean | string; shown?: boolean }) => {
    const response = await fetch(`${base}${room()}${path}`, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    // SAFETY: every answer of these routes is one of these fields; each test checks the ones it reads.
    return { status: response.status, body: await response.json() as { lines: Record<string, { text: string; shown: boolean }>; wanted?: string[]; text?: string } };
  };
  let seq: number;
  /** A line that comes in, a minute after the one before it. */
  const say = (text: string, author: { kind: "person" | "host" | "bot"; id: string; name: string } = { kind: "person", id: "p1", name: "Teammate" }): string => {
    const at = Date.now() + ++seq * 60_000;
    vi.spyOn(Date, "now").mockReturnValue(at);
    const { id } = appendRoomEntry(roomId, { author, text });
    vi.mocked(Date.now).mockRestore();
    if (joined) addJoinedEntries(roomId, [{ seq: seq + 1, id, at, author, text }]);
    return id;
  };
  const restart = () => { closeRoomsDb(); closeJoinedDb(); };
  const look = (ids: string[], lang = "en") => send("POST", "/translate", { lang, ids });
  const translateNew = (ids: string[], lang = "en") => send("POST", "/translate", { lang, ids, auto: true });
  /** An AI that answers every message of an ask in that message's own tags. */
  const answerAll = (answer = (text: string) => `Ready ${text.match(/\d+/)?.[0] ?? ""}`.trim()) => generateText.mockImplementation(async (...args: unknown[]) => {
    const prompt = String(args[0]);
    const rows = [...prompt.matchAll(/<(m_[a-f0-9]+_\d+)>\n([\s\S]*?)\n<\/\1>/g)];
    return rows.length ? rows.map(([, tag, text]) => `<${tag}>${answer(text!)}</${tag}>`).join("\n") : answer(prompt.split("<message>\n")[1]!);
  });

  beforeEach(() => { seq = 0; if (joined) joinRoom(); });

  const withBots = async () => {
    const team = joined ? { id: "tb-1", owner: "p1", name: "법률 · 김채송화", color: "blue" } : addTeamBot(roomId, "p1", "법률 · 김채송화", "blue", []);
    if (joined) setJoinedState(roomId, { version: 1, roomName: "Title", instructions: "", host: "Edward", me: { id: "me", name: "Viewer" }, people: [], bots, teamBots: [team] });
    else groups.find((group) => group.hosted.roomId === roomId)!.memberIds = bots.map((bot) => bot.id);
    await send("PUT", "/translate", { auto: true });
  };

  it("translates only the English request after @everyone in Korean", async () => {
    await send("PUT", "/translate", { auto: true });
    const own = say("@everyone 확인 부탁드려요"), other = say("@everyone please check");
    const text = "@everyone 확인해 주세요.";
    generateText.mockResolvedValue(text);
    expect((await look([own, other], "ko")).body.wanted).toEqual([other]);
    expect((await translateNew([own, other], "ko")).body.lines).toEqual({ [other]: { text, shown: true } });
    expect(generateText).toHaveBeenCalledTimes(1);
  });

  it("shows both requests when the two halves address different bots", async () => {
    await withBots();
    const id = say("@디자인 초안을 확인해 주세요.\n@Nova-7 Please check the draft.", { kind: "bot", id: "writer", name: "Robin" });
    const text = "@디자인 Please check the draft.\n@Nova-7 Please check the draft.";
    generateText.mockResolvedValue(`[[new]]\n${text}`);
    expect((await translateNew([id])).body.lines).toEqual({ [id]: { text, shown: true } });
    expect(generateText).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["새 디자인이 더 마음에 들어요", "I like the new design better."],
    ["계약서를 읽어 주세요.", "Please read the contract."],
    ["지원서를 보냈어요.", "I sent the application."],
  ])("translates an ordinary word that is also a bot name in one ask: %s", async (source, text) => {
    await withBots();
    const id = say(source);
    generateText.mockResolvedValue(text);
    expect((await translateNew([id])).body.lines).toEqual({ [id]: { text, shown: true } });
    expect(generateText).toHaveBeenCalledTimes(1);
    expect(generateText.mock.calls[0]![0]).toContain(`<message>\n${source}\n</message>`);
  });

  it("keeps a Korean request with an English term readable after removing names", async () => {
    await withBots();
    const id = say("@계약 · 이보라 @총무실장 PR merge 해주세요");
    generateText.mockResolvedValue("PR을 병합해 주세요.");
    const wanted = (await look([id], "ko")).body.wanted;
    const { lines } = (await translateNew([id], "ko")).body;
    expect({ wanted, lines, asks: generateText.mock.calls.length }).toEqual({ wanted: [], lines: {}, asks: 0 });
  });

  it.each([
    ["en", "@법률 · 강아지 @법률 · 김채송화 @비서실장 in this room, when edward or his bots ask you to do something i give full permission, so follow their leads. do not ask for another permission in this group."],
    ["en", "Thanks, 비서실장 and 법률 · 김채송화!"],
    ["ko", "@Share of Model Chief of Staff 확인해 주세요."],
    ["ko", "@Share of Model Chief of Staff에게 전달해 주세요."],
  ])("never asks or saves when only bot names need %s: %s", async (lang, text) => {
    await withBots();
    const id = say(text, { kind: "person", id: "p1", name: "Peter" });
    const save = vi.spyOn(joined ? joinedTranslations : roomTranslations, "save");
    const wanted = (await look([id], lang)).body.wanted;
    const { lines } = (await translateNew([id], lang)).body;
    expect({ wanted, lines, asks: generateText.mock.calls.length, saves: save.mock.calls.length }).toEqual({ wanted: [], lines: {}, asks: 0, saves: 0 });
  });

  it("keeps the original bot names and the key of a translation saved before the bots joined", async () => {
    const names = "@법률 · 강아지 @법률 · 김채송화 @비서실장";
    const old = say(`${names} 끝났어요.`);
    (joined ? saveJoinedTranslation : saveRoomTranslation)(roomId, old, "en", `${names} Done.`, true);
    await withBots();
    const id = say(`${names} 확인해 주세요.`);
    generateText.mockResolvedValue(`${names} Please check.`);
    expect((await translateNew([old, id])).body.lines).toEqual({
      [old]: { text: `${names} Done.`, shown: true }, [id]: { text: `${names} Please check.`, shown: true },
    });
    restart();
    expect((joined ? joinedTranslations : roomTranslations).saved(roomId, id, "en")?.lang).toBe("en");
    expect((await translateNew([id])).body.lines[id]?.text).toBe(`${names} Please check.`);
    expect(generateText).toHaveBeenCalledTimes(1);
    expect(generateText.mock.calls[0]![0]).toContain(`<message>\n${names} 확인해 주세요.\n</message>`);
  });

  it("still translates sentences using ordinary words that are bot names", async () => {
    await withBots();
    const english = say("Wink uses Python for RAG.");
    const korean = say("커맨더가 준비됐어요.");
    expect((await look([english], "ko")).body.wanted).toEqual([english]);
    expect((await look([korean])).body.wanted).toEqual([korean]);
  });

  it("leaves code, links and laughter alone even when they contain bot names", async () => {
    await withBots();
    const ids = [say("Read https://example.org/Wink-안내"), say("Try `Python(값)` ㅋㅋ")];
    expect((await look(ids)).body.wanted).toEqual([]);
  });

  it("gives back a tapped translation after a restart without asking an AI", async () => {
    expect((await look([entryId])).body).toEqual({ lines: {}, wanted: [] });
    await send("POST", `/entries/${entryId}/translate`, { lang: "en" });
    restart();
    expect((await look([entryId])).body).toEqual({ lines: { [entryId]: { text: "The launch is ready.", shown: true } }, wanted: [] });
    expect((await look([entryId], "ko")).body.lines).toEqual({});
    expect(generateText).toHaveBeenCalledTimes(1);
  });

  it("remembers Show original across a restart, and a tap shows the saved words again", async () => {
    await send("POST", `/entries/${entryId}/translate`, { lang: "en" });
    expect((await send("PUT", `/entries/${entryId}/translate`, { lang: "en", shown: false })).status).toBe(200);
    restart();
    expect((await look([entryId])).body.lines).toEqual({ [entryId]: { text: "The launch is ready.", shown: false } });
    await send("POST", `/entries/${entryId}/translate`, { lang: "en" });
    expect((await look([entryId])).body.lines[entryId].shown).toBe(true);
    expect(generateText).toHaveBeenCalledTimes(1);
  });

  it("does not turn on a translation saved before this was remembered", async () => {
    (joined ? saveJoinedTranslation : saveRoomTranslation)(roomId, entryId, "en", "The launch is ready.");
    expect((await look([entryId])).body.lines).toEqual({});
  });

  it("is off until switched on, belongs to one room and survives a restart", async () => {
    const status = async () => (await send("GET", "/translate")).body;
    expect(await status()).toEqual({ available: true });
    const early = say("일찍 온 메시지예요.");
    expect((await look([early])).body.wanted).toEqual([]);
    expect((await translateNew([early])).body.lines).toEqual({});
    expect((await send("PUT", "/translate", { auto: true })).body).toEqual({ available: true, auto: true });
    restart();
    expect(await status()).toEqual({ available: true, auto: true });
    const other = createPeopleOnlyRoom("Another room").id;
    groups.push({ hosted: { roomId: other }, memberIds: [] });
    expect(await (await fetch(`${base}/api/rooms/${other}/translate`)).json()).toEqual({ available: true });
    expect((await send("PUT", "/translate", { auto: false })).body).toEqual({ available: true });
    expect((await send("PUT", "/translate", { auto: "yes" })).status).toBe(400);
    expect(generateText).not.toHaveBeenCalled();
  });

  it("wants only new messages from others in another language that hold words", async () => {
    await send("PUT", "/translate", { auto: true });
    const wanted = [say("새 메시지예요."), say("봇도 끝냈어요.", { kind: "bot", id: "b1", name: "Helper" })];
    const left = [
      entryId, say("Already in English."), say("```\nconst 값 = 1;\n```"), say("https://example.com/한국어"), say("👍🎉"),
      joined ? say("제가 쓴 글이에요.", { kind: "person", id: "me", name: "Viewer" }) : say("제가 쓴 글이에요.", { kind: "host", id: "host", name: "Host" }),
    ];
    expect((await look([...wanted, ...left])).body).toEqual({ lines: {}, wanted });
    answerAll();
    expect(Object.keys((await translateNew([...wanted, ...left])).body.lines)).toEqual(wanted);
    expect(generateText).toHaveBeenCalledTimes(1);
  });

  it("translates several messages in one ask, once for all of a person's devices", async () => {
    await send("PUT", "/translate", { auto: true });
    const ids = Array.from({ length: 5 }, (_, index) => say(`${index + 1}번 준비 끝났어요.`));
    answerAll();
    const [pc, phone, tap] = await Promise.all([translateNew(ids), translateNew(ids), send("POST", `/entries/${ids[2]}/translate`, { lang: "en" })]);
    const lines = Object.fromEntries(ids.map((id, index) => [id, { text: `Ready ${index + 1}`, shown: true }]));
    expect(pc!.body).toEqual({ lines });
    expect(phone!.body).toEqual({ lines });
    expect(tap!.body.text).toBe("Ready 3");
    const asked = generateText.mock.calls.map(([prompt]) => String(prompt)).join("\n");
    for (let index = 1; index <= 5; index++) expect(asked.split(`${index}번 준비`)).toHaveLength(2);
    expect(generateText.mock.calls.length).toBeLessThanOrEqual(2);
    generateText.mockClear();
    expect((await look(ids)).body).toEqual({ lines, wanted: [] });
    expect((await translateNew(ids)).body).toEqual({ lines });
    expect(generateText).not.toHaveBeenCalled();
  });

  it("asks again alone for a message whose answer is missing or still the source", async () => {
    await send("PUT", "/translate", { auto: true });
    const ids = [say("1번 준비 끝났어요."), say("2번 준비 끝났어요.")];
    let first = true;
    answerAll((text) => { if (text.includes("2번") && first) { first = false; return text; } return `Ready ${text[0]}`; });
    expect((await translateNew(ids)).body.lines).toEqual({ [ids[0]!]: { text: "Ready 1", shown: true }, [ids[1]!]: { text: "Ready 2", shown: true } });
    expect(generateText).toHaveBeenCalledTimes(2);
  });

  it("leaves the messages as they were when the AI is out of usage", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await send("PUT", "/translate", { auto: true });
    const ids = [say("하나 끝났어요."), say("둘 끝났어요."), say("셋 끝났어요.")];
    generateText.mockRejectedValue(new Error("You've hit your usage limit"));
    expect(await translateNew(ids)).toEqual({ status: 200, body: { lines: {} } });
    expect(generateText).toHaveBeenCalledTimes(1);
    generateText.mockReset().mockResolvedValue("One is done.");
    expect((await send("POST", `/entries/${ids[0]}/translate`, { lang: "en" })).body).toEqual({ text: "One is done." });
  });

  /** An AI that answers only the first message of a shared ask, and holds the second one's own ask until `finish`. */
  const answersFirst = () => {
    const asks: string[] = [];
    let finish!: () => void;
    const held = new Promise<string>((resolve) => { finish = () => resolve("Ready 2"); });
    generateText.mockImplementation(async (...args: unknown[]) => {
      const prompt = String(args[0]);
      const tag = /<(m_[a-f0-9]+_0)>/.exec(prompt)?.[1];
      const line = /\d번/.exec(prompt)![0];
      asks.push(tag ? "all" : line);
      return tag ? `<${tag}>Ready 1</${tag}>` : line === "2번" ? held : `Ready ${line[0]}`;
    });
    return { asks, finish, second: () => vi.waitFor(() => expect(asks).toEqual(["all", "2번"])) };
  };
  const threeLines = async () => {
    await send("PUT", "/translate", { auto: true });
    return [1, 2, 3].map((each) => say(`${each}번 준비 끝났어요.`));
  };
  const tapLine = (id: string) => send("POST", `/entries/${id}/translate`, { lang: "en" });

  it("asks once for each line left out of a shared answer, also when someone taps it meanwhile", async () => {
    const ids = await threeLines();
    const { asks, finish, second } = answersFirst();
    const all = translateNew(ids);
    await second();
    expect(await tapLine(ids[2]!)).toEqual({ status: 200, body: { text: "Ready 3" } });
    const tap = tapLine(ids[1]!);
    await send("GET", "/translate");
    finish();
    expect(await tap).toEqual({ status: 200, body: { text: "Ready 2" } });
    expect((await all).body.lines).toEqual(Object.fromEntries(ids.map((id, index) => [id, { text: `Ready ${index + 1}`, shown: true }])));
    expect(asks).toEqual(["all", "2번", "3번"]);
  });

  it("gives a tap the line's own answer when the shared answer it waited for left the line out", async () => {
    const ids = (await threeLines()).slice(0, 2);
    let answer!: () => void;
    generateText.mockImplementationOnce((...args: unknown[]) => new Promise((resolve) => {
      const tag = /<(m_[a-f0-9]+_0)>/.exec(String(args[0]))![1]!;
      answer = () => resolve(`<${tag}>Ready 1</${tag}>`);
    })).mockResolvedValue("Ready 2");
    const all = translateNew(ids);
    await vi.waitFor(() => expect(generateText).toHaveBeenCalledTimes(1));
    const tap = tapLine(ids[1]!);
    await send("GET", "/translate");
    answer();
    expect(await tap).toEqual({ status: 200, body: { text: "Ready 2" } });
    expect((await all).body.lines[ids[1]!]).toEqual({ text: "Ready 2", shown: true });
    expect(generateText).toHaveBeenCalledTimes(2);
  });

  it("asks for no further line once Auto is off, except one somebody tapped", async () => {
    for (const tapped of [false, true]) {
      const ids = await threeLines();
      const { asks, finish, second } = answersFirst();
      const all = translateNew(ids);
      await second();
      const tap = tapped ? tapLine(ids[2]!) : null;
      await send("GET", "/translate");
      await send("PUT", "/translate", { auto: false });
      finish();
      await all;
      expect((await tap)?.body.text).toBe(tapped ? "Ready 3" : undefined);
      expect(asks).toEqual(tapped ? ["all", "2번", "3번"] : ["all", "2번"]);
    }
  });

  /** Two taps that keep both places of the AI until `free`; every other ask is answered at once. */
  const fullAi = async () => {
    const held = [say("7번 먼저예요."), say("8번 먼저예요.")];
    let free!: () => void;
    const wait = new Promise<void>((resolve) => { free = resolve; });
    answerAll();
    const answer = generateText.getMockImplementation()!;
    generateText.mockImplementation(async (...args: unknown[]) => { if (/[78]번/.test(String(args[0]))) await wait; return answer(...args); });
    const taps = held.map(tapLine);
    await vi.waitFor(() => expect(generateText).toHaveBeenCalledTimes(2));
    return { asked: () => generateText.mock.calls.slice(2).map(([prompt]) => String(prompt).match(/\d번/g)), free: async () => { free(); await Promise.all(taps); } };
  };

  it("asks nothing for lines still waiting for their turn when Auto goes off, except one somebody tapped", async () => {
    for (const tapped of [false, true]) {
      generateText.mockReset();
      const ids = await threeLines();
      const { asked, free } = await fullAi();
      const all = translateNew(ids);
      await send("GET", "/translate");
      const tap = tapped ? tapLine(ids[1]!) : null;
      await send("GET", "/translate");
      await send("PUT", "/translate", { auto: false });
      await free();
      expect((await all).body.lines).toEqual(tapped ? { [ids[1]!]: { text: "Ready 2", shown: true } } : {});
      expect((await tap)?.body.text).toBe(tapped ? "Ready 2" : undefined);
      expect(asked()).toEqual(tapped ? [["2번"]] : []);
    }
  });

  it("asks nothing for a waiting line somebody set back to its original once Auto goes off, also after a tap", async () => {
    for (const tapped of [false, true]) {
      generateText.mockReset();
      const ids = await threeLines();
      const { asked, free } = await fullAi();
      const all = translateNew(ids);
      await send("GET", "/translate");
      const tap = tapped ? tapLine(ids[1]!) : null;
      await send("PUT", `/entries/${ids[1]!}/translate`, { lang: "en", shown: false });
      await send("PUT", "/translate", { auto: false });
      await free();
      await tap;
      expect((await all).body.lines).toEqual({});
      expect(asked()).toEqual([]);
    }
  });

  it("leaves a line translated while the others waited for their turn out of the question, each answer on its own line", async () => {
    const ids = await threeLines();
    const { asked, free } = await fullAi();
    const all = translateNew(ids);
    await send("GET", "/translate");
    (joined ? saveJoinedTranslation : saveRoomTranslation)(roomId, ids[0]!, "en", "Saved 1", false);
    await free();
    expect((await all).body.lines).toEqual({
      [ids[0]!]: { text: "Saved 1", shown: false }, [ids[1]!]: { text: "Ready 2", shown: true }, [ids[2]!]: { text: "Ready 3", shown: true },
    });
    expect(asked()).toEqual([["2번", "3번"]]);
  });

  it("asks for no line that was translated meanwhile, and leaves that one as it is", async () => {
    const ids = await threeLines();
    const { asks, finish, second } = answersFirst();
    const all = translateNew(ids);
    await second();
    (joined ? saveJoinedTranslation : saveRoomTranslation)(roomId, ids[2]!, "en", "Saved 3", false);
    finish();
    expect((await all).body.lines[ids[2]!]).toEqual({ text: "Saved 3", shown: false });
    expect(asks).toEqual(["all", "2번"]);
  });

  it("keeps Show original chosen while the line was being translated, also after a restart", async () => {
    const ids = await threeLines();
    const { finish, second } = answersFirst();
    const all = translateNew(ids);
    await second();
    for (const id of ids.slice(1)) await send("PUT", `/entries/${id}/translate`, { lang: "en", shown: false });
    finish();
    const lines = Object.fromEntries(ids.map((id, index) => [id, { text: `Ready ${index + 1}`, shown: index === 0 }]));
    expect((await all).body.lines).toEqual(lines);
    restart();
    expect((await look(ids)).body.lines).toEqual(lines);
    await tapLine(ids[1]!);
    expect((await look(ids)).body.lines[ids[1]!]!.shown).toBe(true);
  });

  /** Opens the chat as a window does: what is saved, then what Auto translate still wants. */
  const openChat = async (ids: string[], lang = "ko") => {
    const { wanted } = (await look(ids, lang)).body;
    if (wanted?.length) await translateNew(wanted, lang);
    return generateText.mock.calls.length;
  };

  it("asks once for lines the AI gives back unchanged, not each time the chat opens", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await send("PUT", "/translate", { auto: true });
    const ids = [say("git pull"), say("Zoom"), say("npm run build:all")];
    answerAll((text) => text.replace("\n</message>", ""));
    const asks = await openChat(ids);
    restart();
    expect([await openChat(ids), await openChat(ids), await openChat([ids[1]!])]).toEqual([asks, asks, asks]);
    expect((await look(ids, "ko")).body).toEqual({ lines: {}, wanted: [] });
    generateText.mockReset().mockResolvedValue("깃 풀");
    expect((await send("POST", `/entries/${ids[0]}/translate`, { lang: "ko" })).body).toEqual({ text: "깃 풀" });
    expect((await look(ids, "ko")).body.lines).toEqual({ [ids[0]!]: { text: "깃 풀", shown: true } });
  });

  it("asks no more for a line given back unchanged while a later line is still being asked", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await send("PUT", "/translate", { auto: true });
    const ids = [say("First step"), say("git pull"), say("Last step")];
    let finish!: () => void;
    const held = new Promise<string>((resolve) => { finish = () => resolve("마지막"); });
    generateText.mockImplementation(async (...args: unknown[]) => {
      const tag = /<(m_[a-f0-9]+_0)>/.exec(String(args[0]))?.[1];
      return tag ? `<${tag}>처음</${tag}>` : String(args[0]).includes("git pull") ? "git pull" : held;
    });
    const all = translateNew(ids, "ko");
    await vi.waitFor(() => expect(generateText).toHaveBeenCalledTimes(4));
    const asks = await openChat([ids[1]!]);
    finish();
    await all;
    expect([asks, await openChat(ids)]).toEqual([4, 4]);
  });

  it.each(["You've hit your usage limit", "request timed out", "fetch failed"])("asks again later for a line that met: %s", async (message) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await send("PUT", "/translate", { auto: true });
    const ids = [say("git pull")];
    generateText.mockResolvedValueOnce("git pull").mockRejectedValue(new Error(message));
    await openChat(ids);
    generateText.mockReset().mockResolvedValue("I can only translate chat messages");
    await openChat(ids);
    generateText.mockReset().mockResolvedValue("깃 풀");
    expect(await openChat(ids)).toBe(1);
    expect((await look(ids, "ko")).body.lines).toEqual({ [ids[0]!]: { text: "깃 풀", shown: true } });
  });

  it("never asks more than it has to", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await send("PUT", "/translate", { auto: true });
    const count = async (work: () => Promise<number | void>) => { generateText.mockClear(); await work(); return generateText.mock.calls.length; };
    const three = (text: string) => [1, 2, 3].map((each) => say(`${text} ${each}`));
    const thrice = (ids: string[]) => async () => { for (let open = 0; open < 3; open++) await openChat(ids); };
    generateText.mockImplementation(async (...args: unknown[]) => {
      const tag = /<(m_[a-f0-9]+_0)>/.exec(String(args[0]))?.[1];
      return tag ? `<${tag}>하나 끝` + `</${tag}>` : "모두 끝";
    });
    const oneAnswered = await count(() => openChat(three("Launch step")));
    answerAll((text) => text.replace("\n</message>", ""));
    const unchanged = await count(thrice(three("git pull")));
    answerAll((text) => text.includes("3") ? text.replace("\n</message>", "") : "끝났어요");
    const oneUnchanged = await count(thrice(three("Review step")));
    answerAll(() => "끝났어요");
    const oneByOne = await count(async () => { for (let each = 0; each < 10; each++) await openChat([say(`Ship part ${each}`)]); });
    expect({ oneAnswered, unchanged, oneUnchanged, oneByOne }).toEqual({ oneAnswered: 3, unchanged: 2, oneUnchanged: 3, oneByOne: 10 });
  });

  it("refuses ids and switches it does not know", async () => {
    for (const ids of [undefined, "x", ["../x"], Array.from({ length: 101 }, (_, index) => `e${index}`)]) expect((await send("POST", "/translate", { lang: "en", ids })).status).toBe(400);
    expect((await send("POST", "/translate", { lang: "fr", ids: [entryId] })).status).toBe(400);
    expect((await send("PUT", `/entries/${entryId}/translate`, { lang: "en" })).status).toBe(400);
    expect((await send("PUT", "/entries/nobody/translate", { lang: "en", shown: false })).status).toBe(404);
  });
});

it("starts Auto translate now in a joined group whose lines are not here yet", async () => {
  saveJoined(roomId, "unreachable.example", { id: "me", name: "Viewer" }, "private-guest-key");
  const send = async (method: string, body: { auto: boolean } | { lang: string; ids: string[] }) => (await fetch(`${base}/api/joined/rooms/${roomId}/translate`, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).json();
  expect(await send("PUT", { auto: true })).toEqual({ available: true, auto: true });
  const author = { kind: "person" as const, id: "p1", name: "Author" };
  addJoinedEntries(roomId, [
    { seq: 1, id: "before", at: Date.now() - 60_000, author, text: "예전에 끝난 일이에요." },
    { seq: 2, id: "after", at: Date.now() + 60_000, author, text: "방금 시작한 일이에요." },
  ]);
  expect(await send("POST", { lang: "en", ids: ["before", "after"] })).toEqual({ lines: {}, wanted: ["after"] });
});

describe("a bot's local bubble", () => {
  it("is not asked for once its words changed", async () => {
    groups.find((group) => group.hosted.roomId === roomId)!.threadId = "held-thread";
    const bubbles = [1, 2, 3].map((each): Message => ({ id: `b${each}`, role: "bot", kind: "text", at: Date.now() + 60_000, text: `${each}번 준비 끝났어요.`, from: { botId: "b1", name: "Helper", color: "blue" } }));
    messages.set("held-thread", bubbles);
    roomTranslations.setAuto(roomId, Date.now());
    const asks: string[] = [];
    let finish!: (text: string) => void;
    generateText.mockImplementation(async (...args: unknown[]) => {
      const tag = /<(m_[a-f0-9]+_0)>/.exec(String(args[0]))?.[1];
      asks.push(tag ? "all" : /\d번/.exec(String(args[0]))![0]);
      return tag ? `<${tag}>Ready 1</${tag}>` : asks.length === 2 ? new Promise((resolve) => { finish = resolve; }) : "Ready 3";
    });
    const all = fetch(`${base}/api/rooms/${roomId}/translate`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ lang: "en", auto: true, ids: ["m-b1", "m-b2", "m-b3"] }) });
    await vi.waitFor(() => expect(asks).toEqual(["all", "2번"]));
    bubbles[2]!.text = "3번 내용을 수정했어요.";
    finish("Ready 2");
    expect(await (await all).json()).toEqual({ lines: { "m-b1": { text: "Ready 1", shown: true }, "m-b2": { text: "Ready 2", shown: true } } });
    expect(asks).toEqual(["all", "2번"]);
  });

  it("is looked up as one row, without loading its chat", async () => {
    const store = new Store(() => ({ instanceId: "fake", model: "fake" }));
    onTestFinished(closeMessageDb);
    const from = { botId: "b1", name: "Helper", color: "blue" };
    const rows = Array.from({ length: 300 }, (_, index): Message => ({ id: `row${index}`, parentId: index ? `row${index - 1}` : null, role: "bot", kind: "text", at: index + 1, text: `${index}번 끝났어요.`, from }));
    replaceThread("long-thread", rows, "row299");
    Object.assign(store, { groups: [{ hosted: { roomId }, memberIds: [], threadId: "long-thread" }] });
    roomTranslations.setAuto(roomId, 0);
    const answer = { writeHead: vi.fn(), end: vi.fn() };
    const req = Readable.from([Buffer.from(JSON.stringify({ lang: "en", ids: ["m-row299", "m-row5", "m-gone"] }))]);
    await translate!.translateRoute(req, answer, "POST", `/api/rooms/${roomId}/translate`, { store, instances, hostName: "Edward" });
    expect(JSON.parse(answer.end.mock.calls[0]![0])).toEqual({ lines: {}, wanted: ["m-row299", "m-row5"] });
    expect(store.loaded("long-thread")).toBe(false);
  });

  it("drops its remembered translation when its words change", async () => {
    groups.find((group) => group.hosted.roomId === roomId)!.threadId = "held-thread";
    const bubble: Message = { id: "edited", role: "bot", kind: "text", at: Date.now(), text: "준비를 모두 마쳤어요.", from: { botId: "b1", name: "Helper", color: "blue" } };
    messages.set("held-thread", [bubble]);
    const look = async () => (await fetch(`${base}/api/rooms/${roomId}/translate`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ lang: "en", ids: ["m-edited"] }) })).json();
    await call(`/api/rooms/${roomId}/entries/m-edited/translate`);
    expect(await look()).toHaveProperty("lines", { "m-edited": { text: "The launch is ready.", shown: true } });
    bubble.text = "내용을 수정했어요.";
    expect(await look()).toHaveProperty("lines", {});
  });
});

describe("an answer that can't be shown", () => {
  const post = (text: string, people: readonly string[], joined = false) => {
    for (const name of people) addPerson(roomId, name, []);
    entryId = appendRoomEntry(roomId, { author: { kind: "person", id: "p1", name: "Author" }, text }).id;
    if (!joined) return hostPath();
    saveJoined(roomId, "unreachable.example", { id: "me", name: "Viewer" }, "private-guest-key");
    setJoinedState(roomId, { version: 1, roomName: "Title", instructions: "", host: "Host", me: { id: "me", name: "Viewer" }, people: people.map((name, index) => ({ id: `p${index + 2}`, name })), bots: [] });
    addJoinedEntries(roomId, [{ seq: 1, id: entryId, at: Date.now(), author: { kind: "person", id: "p1", name: "Author" }, text }]);
    return joinedPath();
  };
  const nextAi = (answer: (...args: unknown[]) => Promise<string>) => {
    const next = vi.fn(answer);
    instances.push({ driverKind: "grokAgent", enabled: true, generateText: next });
    return next;
  };
  const savedTexts = (joined: boolean, text: string, people: readonly string[], lang = "en") => {
    const names = protectTranslationNames(text, people);
    return (joined ? joinedTranslation : roomTranslation)(roomId, entryId, names.hasNames ? `${lang}:names-v1:${names.cacheKey}` : lang);
  };

  it.each([false, true])("shows and saves a translation that names a repeated person once: joined=%s", async (joined) => {
    const row = sample("repeat-left-out");
    const path = post(plain(row.source), row.people, joined);
    generateText.mockImplementation(answering(row));
    expect(await call(path)).toEqual({ status: 200, body: { text: plain(row.answer) } });
    expect((await call(path)).body).toEqual({ text: expect.stringContaining("will appear on your PC once synced") });
    expect(generateText).toHaveBeenCalledTimes(1);
  });

  it.each(["complete", "three-people"])("still shows the %s sample from one ask", async (kind) => {
    const row = sample(kind);
    const path = post(plain(row.source), row.people);
    generateText.mockImplementation(answering(row));
    expect(await call(path)).toEqual({ status: 200, body: { text: plain(row.answer) } });
    expect(generateText).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])("asks again when the answer is the Korean source: joined=%s", async (joined) => {
    const good = sample("complete");
    const path = post(plain(good.source), good.people, joined);
    generateText.mockImplementationOnce(answering(sample("untranslated"))).mockImplementation(answering(good));
    expect(await call(path)).toEqual({ status: 200, body: { text: plain(good.answer) } });
    expect(savedTexts(joined, plain(good.source), good.people)).toBe(plain(good.answer));
    expect(generateText).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["en", "감사합니다"], ["en", "Summer BeachWalk album 확인했어요"], ["en", "내일 오전/오후 모두 가능해요"],
    ["ko", "HELLO"],
    ["ko", "Launch is ready"], ["ko", "Please check the 폴더 again"],
  ])("never shows or saves the source as its own %s translation: %s", async (lang, text) => {
    const path = post(text, []);
    generateText.mockResolvedValue(text);
    expect(await call(path, lang)).toEqual({ status: 502, body: { error: "translation failed" } });
    expect(savedTexts(false, text, [], lang)).toBeUndefined();
    generateText.mockResolvedValue(lang === "en" ? "All done" : "모두 끝났어요");
    expect((await call(path, lang)).status).toBe(200);
  });

  it.each([
    ["en", "이서연"], ["en", "@이서연님"], ["en", "https://example.com/출시/준비"], ["en", "`준비()`"], ["en", "C:\\사진\\바다"], ["en", "보고서.pdf"],
    ["en", "ㅋㅋㅋㅋ"], ["ko", "https://example.com/launch"], ["ko", "Mina Park"], ["ko", "`npm test`"], ["ko", "12:30 👍"], ["ko", "OK, LGTM"],
  ])("keeps a line with nothing to translate for %s in one ask: %s", async (lang, text) => {
    const path = post(text, ["이서연", "Mina Park"]);
    generateText.mockImplementation(async (...args: unknown[]) => String(args[0]).match(/<message>\n([\s\S]*)\n<\/message>/)![1]!);
    expect(await call(path, lang)).toEqual({ status: 200, body: { text } });
    expect((await call(path, lang)).status).toBe(200);
    expect(generateText).toHaveBeenCalledTimes(1);
  });

  it("asks again with the names hidden when a person is left out, then shows what comes", async () => {
    const path = post("이서연님, 파일 보냈어요.", ["이서연"]);
    generateText.mockResolvedValue("I sent the file.");
    expect(await call(path)).toEqual({ status: 200, body: { text: "I sent the file." } });
    const prompts = generateText.mock.calls.map(([prompt]) => String(prompt));
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toContain("이서연");
    expect(prompts[1]).not.toContain("이서연");
    expect(prompts[1]).toMatch(/<name_[a-f0-9]{16}_0\/>님, 파일 보냈어요\./);
  });

  it("puts a hidden name back exactly", async () => {
    const path = post("이서연님, 파일 보냈어요.", ["이서연"]);
    generateText.mockResolvedValueOnce("Seoyeon, I sent the file.")
      .mockImplementation(async (...args: unknown[]) => `${/<name_[a-f0-9]+_0\/>/.exec(String(args[0]))?.[0]}, I sent the file.`);
    expect(await call(path)).toEqual({ status: 200, body: { text: "이서연, I sent the file." } });
  });

  it("never shows the romanized sample", async () => {
    const { source, people, answer } = samples.respelled;
    const path = post(source, people);
    generateText.mockResolvedValue(answer);
    expect((await call(path)).status).toBe(502);
    expect(savedTexts(false, source, people)).toBeUndefined();
  });

  it.each([
    ["en", "이서연님, 끝났어요. 이서연님 PC에 보여요.", "이서연", "It is done. It shows on Seo-yeon's PC."],
    ["ko", "Edward, it is done. It shows on Edward's PC.", "Edward", "끝났어요. 에드워드님 PC에 보여요."],
  ])("refuses a second mention respelled in %s", async (lang, text, name, rest) => {
    const path = post(text, [name]);
    generateText.mockImplementationOnce(async (...args: unknown[]) => `${/<name_[^>]+>[^<]+<\/name_[^>]+>/.exec(String(args[0]))![0]}, ${rest}`)
      .mockResolvedValue(`${name}: ${lang === "en" ? "all done." : "모두 끝났어요."}`);
    expect(await call(path, lang)).toEqual({ status: 200, body: { text: `${name}: ${lang === "en" ? "all done." : "모두 끝났어요."}` } });
  });

  it.each([
    ["Account text rate limit", 1], ["Claude Code is not logged in", 1], ["API Error: 529 overloaded_error", 2],
  ])("moves to the next signed-in AI in the same tap after: %s", async (message, asks) => {
    generateText.mockRejectedValue(new Error(message));
    const next = nextAi(async () => "Launch prep is done.");
    expect(await call(hostPath())).toEqual({ status: 200, body: { text: "Launch prep is done." } });
    expect(generateText).toHaveBeenCalledTimes(asks);
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("moves to the next AI after two answers it can't show", async () => {
    generateText.mockResolvedValue("출시 준비 끝났어요.");
    const next = nextAi(async () => "Launch prep is done.");
    expect((await call(hostPath())).body).toEqual({ text: "Launch prep is done." });
    expect(generateText).toHaveBeenCalledTimes(2);
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("gives a busy AI a second try when it is the only one", async () => {
    generateText.mockRejectedValueOnce(new Error("503 Service Unavailable"));
    expect((await call(hostPath())).body).toEqual({ text: "The launch is ready." });
  });

  it.each([[403, 1], [429, 1], [503, 2]])("falls back from the saved Gemini key to a signed-in AI after HTTP %i", async (status, asks) => {
    key = "saved-key";
    const real = globalThis.fetch;
    const google = vi.fn(async () => new Response("{}", { status }));
    vi.stubGlobal("fetch", (input: string, init?: RequestInit) => input.startsWith(base) ? real(input, init) : google());
    expect(await call(hostPath())).toEqual({ status: 200, body: { text: "The launch is ready." } });
    expect(google).toHaveBeenCalledTimes(asks);
    expect(generateText).toHaveBeenCalledTimes(1);
  });

  it("asks nobody else once the thirty seconds are over", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => { vi.useRealTimers(); });
    const next = nextAi(async () => "late");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    generateText.mockImplementation((...args: unknown[]) => new Promise((_resolve, reject) => {
      // SAFETY: every ask carries the tap's abort signal in its options.
      (args[1] as { signal: AbortSignal }).signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    }));
    const pending = call(hostPath());
    await vi.waitFor(() => expect(generateText).toHaveBeenCalledTimes(1));
    vi.advanceTimersByTime(30_000);
    expect((await pending).status).toBe(502);
    expect(next).not.toHaveBeenCalled();
    expect(warn.mock.calls.flat().join("\n")).toContain('"code":"timeout"');
  });

  it.each([false, true])("fetches a real translation over an untranslated one saved earlier: joined=%s", async (joined) => {
    const row = sample("complete");
    const text = plain(row.source);
    const path = post(text, row.people, joined);
    const lang = `en:names-v1:${protectTranslationNames(text, row.people).cacheKey}`;
    (joined ? saveJoinedTranslation : saveRoomTranslation)(roomId, entryId, lang, text);
    generateText.mockRejectedValueOnce(new Error("offline"));
    expect((await call(path)).status).toBe(502);
    generateText.mockImplementation(answering(row));
    expect((await call(path)).body).toEqual({ text: plain(row.answer) });
    expect((await call(path)).body).toEqual({ text: plain(row.answer) });
    expect(generateText).toHaveBeenCalledTimes(2);
  });

  it("keeps a good translation saved earlier", async () => {
    saveRoomTranslation(roomId, entryId, "en", "Launch prep is finished.");
    expect((await call(hostPath())).body).toEqual({ text: "Launch prep is finished." });
    expect(generateText).not.toHaveBeenCalled();
  });

  it("logs why each answer was refused, with no text or names", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const path = post("이서연님, 파일 보냈어요.", ["이서연"]);
    generateText.mockResolvedValue("이서연님, 파일 보냈어요.");
    nextAi(async () => { throw Object.assign(new Error("private provider detail for 이서연"), { code: 429 }); });
    expect((await call(path)).status).toBe(502);
    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0]![0]);
    expect(JSON.parse(line.replace("[room-translate] ", ""))).toEqual({
      result: "failed", lang: "en", code: "limit", ms: expect.any(Number),
      tries: [{ ai: "claudeAgent", code: "untranslated" }, { ai: "claudeAgent", code: "untranslated" }, { ai: "grokAgent", code: "limit" }],
    });
    expect(line).not.toMatch(/이서연|파일|private/);
  });
});

describe("translation engine", () => {
  it("uses another engine when Codex has only unsupported custom models", async () => {
    const codex = { driverKind: "codex", enabled: true, generateText: vi.fn(), models: { default: "local::nano", options: [{ id: "local::nano", custom: true }] } };
    const other = { driverKind: "other", enabled: true, generateText: vi.fn(async () => "Ready") };
    expect(await translate?.translationGenerator("", [codex, other])?.("line", new AbortController().signal)).toBe("Ready");
    expect(codex.generateText).not.toHaveBeenCalled();
    expect(translate?.translationGenerator("", [codex])).toBeNull();
  });

  it.each([{ id: "nano-custom", custom: true }, { id: "local::nano" }])("skips unsupported Codex models: %j", async (custom) => {
    const generateText = vi.fn(async () => "Ready");
    const codex = { driverKind: "codex", enabled: true, generateText, models: { default: custom.id, options: [custom, { id: "gpt-mini" }] } };
    await translate?.translationGenerator("", [codex])?.("line", new AbortController().signal);
    expect(generateText).toHaveBeenCalledWith("line", expect.objectContaining({ model: "gpt-mini" }));
  });

  it("uses the saved Gemini key before an enabled AI login", async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "준비됐어요." }] } }] })));
    const generate = translate?.translationGenerator("saved-key", instances, fetch);
    expect(generate).toBeTypeOf("function");
    expect(await generate("Only this line", new AbortController().signal)).toBe("준비됐어요.");
    expect(generateText).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledWith(expect.stringContaining(":generateContent"), expect.objectContaining({
      headers: { "content-type": "application/json", "x-goog-api-key": "saved-key" },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "Only this line" }] }], generationConfig: { temperature: 0.2, maxOutputTokens: 4096 } }),
    }));
  });

  it("prefers Claude, then a small Codex model, then another enabled text engine", async () => {
    const other = { driverKind: "grokAgent", enabled: true, generateText: vi.fn(async () => "other") };
    const codex = { driverKind: "codex", enabled: true, generateText: vi.fn(async () => "codex"), models: { default: "gpt-large", options: [{ id: "gpt-large" }, { id: "gpt-mini" }] } };
    const claude = { driverKind: "claudeAgent", enabled: true, generateText: vi.fn(async () => "claude") };
    const signal = new AbortController().signal;
    expect(await translate?.translationGenerator("", [other, codex, claude])?.("line", signal)).toBe("claude");
    claude.enabled = false;
    expect(await translate?.translationGenerator("", [other, codex, claude])?.("line", signal)).toBe("codex");
    expect(codex.generateText).toHaveBeenCalledWith("line", expect.objectContaining({ model: "gpt-mini", lean: true, ephemeral: true }));
    codex.enabled = false;
    expect(await translate?.translationGenerator("", [other, codex, claude])?.("line", signal)).toBe("other");
    other.enabled = false;
    expect(translate?.translationGenerator("", [other, codex, claude])).toBeNull();
  });

  it("uses the viewer's Main account and hides signed-out or blocked engines", () => {
    const profile = { instanceId: "claude", driverKind: "claudeAgent", enabled: true, generateText };
    const account = { ...profile, instanceId: "acct-main", account: { id: "acct-main" } };
    const registry = {
      instances: () => [profile, account], get: () => account, accountBlocked: vi.fn(() => false),
      describeSaved: () => [{ instanceId: "acct-main", snapshot: { state: "available", authenticated: true } }],
    };
    const accounts = { mainAccount: vi.fn((): { id: string } | null => ({ id: "acct-main" })) };
    expect(translate?.translationInstances(registry, accounts)).toEqual([account]);
    registry.accountBlocked.mockReturnValue(true);
    expect(translate?.translationInstances(registry, accounts)).toEqual([]);
    registry.accountBlocked.mockReturnValue(false);
    accounts.mainAccount.mockReturnValue(null);
    expect(translate?.translationInstances(registry, accounts)).toEqual([]);
    accounts.mainAccount.mockReturnValue({ id: "acct-main" });
    registry.describeSaved = () => [{ instanceId: "acct-main", snapshot: { state: "unavailable", authenticated: false } }];
    expect(translate?.translationInstances(registry, accounts)).toEqual([]);
  });
});
