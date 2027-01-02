import { afterEach, describe, expect, it, vi } from "vitest";

import { request } from "./api-request";
import { t, translate } from "./i18n";

import type { Group, Message } from "@/state/store-types";

import { cantWorkLine } from "../../shared/ask-end";
import { BOTS_PAUSED_LINE } from "../../shared/bot-chain";
import { ROOM_TEXT_MAX } from "../../shared/room-routing";

import {
  filesProblem,
  hostAskEnds,
  hostLines,
  inviteErrorKey,
  isTeamRoom,
  joinedLines,
  joinedPhase,
  joinedRoomIdOf,
  joinedSelection,
  joinErrorKey,
  joinRoom,
  looksLikeRoomCode,
  ROOM_DOCUMENT_MAX_BYTES as DOCUMENT_MAX_BYTES,
  ROOM_IMAGE_MAX_BYTES as IMAGE_MAX_BYTES,
  roomFileRefusal,
  roomMessage,
  roomNoticeText,
  roomTextProblem,
  sendToRoom,
  type JoinedView,
} from "./team-rooms";

const CODE = `wkr1:edward-pc.tail1234.ts.net:inv_mina.wki_${"A".repeat(43)}`;

const group = (patch: Partial<Group>) => ({ id: "g", threadId: "t", name: "Room", memberIds: [], messages: [], ...patch }) as Group;

const view = (status: JoinedView["status"], link: JoinedView["link"]): JoinedView =>
  ({ roomId: "r", status, link, me: { id: "p", name: "Mina" }, state: null });

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("team room shape", () => {
  it("is a hosted room with no bots", () => {
    expect(isTeamRoom(group({ hosted: { roomId: "r" } }))).toBe(true);
    expect(isTeamRoom(group({ hosted: { roomId: "r" }, memberIds: ["nova"] }))).toBe(false);
    expect(isTeamRoom(group({}))).toBe(false);
    expect(isTeamRoom(undefined)).toBe(false);
  });

  it("keeps only authored room lines", () => {
    const messages: Message[] = [
      { id: "a", role: "user", kind: "text", text: "hi", at: 1, author: { kind: "person", id: "p", name: "Mina" }, roomEntryId: "e1" },
      { id: "b", role: "bot", kind: "text", text: "system note", at: 2 },
    ];
    expect(hostLines(messages)).toEqual([{ id: "a", entryId: "e1", at: 1, author: { kind: "person", id: "p", name: "Mina" }, text: "hi", files: [], message: messages[0] }]);
    expect(roomMessage(hostLines(messages)[0]!)).toBe(messages[0]);
  });

  it("keeps a bot's room answer after its bot leaves", () => {
    const messages: Message[] = [{ id: "c", role: "bot", kind: "text", text: "On it", at: 3, from: { botId: "wink", name: "Wink", color: "blue" }, roomEntryId: "e3" }];
    expect(hostLines(messages)).toEqual([{ id: "c", entryId: "e3", at: 3, author: { kind: "bot", id: "wink", name: "Wink" }, text: "On it", files: [], color: "blue", message: messages[0] }]);
  });

  it("keeps joined reply ids on the line and its message adapter", () => {
    const entry = { seq: 2, id: "e2", at: 2, author: { kind: "person" as const, id: "mina", name: "Mina Park" }, text: "reply", replyToId: "e1" };
    const line = joinedLines([entry])[0]!;
    expect(line.replyToId).toBe("e1");
    expect(roomMessage(line)).toMatchObject({ id: "e2", roomEntryId: "e2", replyToId: "e1", text: "reply", author: entry.author });
  });

  it.each([["en", BOTS_PAUSED_LINE], ["ko", "봇끼리 주고받는 메시지를 잠시 멈췄어요. 아무 메시지나 보내면 다시 이어 가요."]] as const)("says that bots stopped in the reader's language, hosted or joined (%s)", (locale, words) => {
    const said = (key: Parameters<typeof t>[0], vars?: Parameters<typeof t>[1]) => translate(locale, key, vars);
    const messages: Message[] = [{ id: "c", role: "bot", kind: "text", text: BOTS_PAUSED_LINE, at: 1, from: { botId: "wink", name: "Wink", color: "blue" }, roomEntryId: "e1" }];
    expect(hostAskEnds(messages, group({}), said, locale)[0]!.text).toBe(words);
    expect(joinedLines([{ seq: 1, id: "e1", at: 1, author: { kind: "bot", id: "wink", name: "Wink" }, text: BOTS_PAUSED_LINE }], [], "p", false, {}, said, locale)[0]!.text).toBe(words);
  });

  it.each([
    ["en", "Wink can't take requests from you yet. Edward has to share Wink with everyone here first.", "Wink can't take requests from you yet. Edward has it on Ask and can switch it to Auto."],
    ["ko", "아직 Wink 봇에게 일을 맡길 수 없어요. Edward 님이 먼저 Wink 봇을 모두와 함께 써야 해요.", "아직 Wink 봇에게 일을 맡길 수 없어요. Edward 님이 '매번 묻기'로 해 두었고, '자동'으로 바꿀 수 있어요."],
  ] as const)("says why a bot can't take a request in the reader's language, not shared or on Ask, hosted or joined (%s)", (locale, notShared, onAsk) => {
    const said = (key: Parameters<typeof t>[0], vars?: Parameters<typeof t>[1]) => translate(locale, key, vars);
    for (const [ask, words] of [[false, notShared], [true, onAsk]] as const) {
      const text = cantWorkLine("Wink", "Edward", ask);
      const messages: Message[] = [{ id: "c", role: "bot", kind: "text", text, at: 1, askEnd: "failed", from: { botId: "wink", name: "Wink", color: "blue" }, roomEntryId: "e1" }];
      expect(hostAskEnds(messages, group({}), said, locale)[0]!.text).toBe(words);
      // a member's PC sends its line without an end
      for (const end of [{}, { askEnd: "failed" as const }]) {
        expect(joinedLines([{ seq: 1, id: "e1", at: 1, author: { kind: "bot", id: "wink", name: "Wink" }, text, ...end }], [], "p", false, {}, said, locale)[0]!.text).toBe(words);
      }
    }
  });

  it("reads joined, link and leave into one phase", () => {
    expect(joinedPhase(view("joined", null))).toBe("connecting");
    expect(joinedPhase(view("joined", "connecting"))).toBe("connecting");
    expect(joinedPhase(view("joined", "live"))).toBe("live");
    expect(joinedPhase(view("joined", "offline"))).toBe("offline");
    expect(joinedPhase(view("removed", "live"))).toBe("removed");
    expect(joinedPhase(view("left", null))).toBe("left");
  });

  it("gives a joined bot line its bot's color, and none to a bot no longer listed", () => {
    const bot = { kind: "bot", id: "b1", name: "Wink" } as const;
    const lines = joinedLines([
      { seq: 1, id: "e1", at: 1, author: bot, text: "on it" },
      { seq: 2, id: "e2", at: 2, author: { ...bot, id: "gone" }, text: "old" },
      { seq: 3, id: "e3", at: 3, author: { kind: "person", id: "p", name: "Mina" }, text: "thanks" },
    ], [{ id: "b1", name: "Wink", color: "blue" }]);
    expect(lines.map((line) => line.color)).toEqual(["blue", undefined, undefined]);
  });

  it("gives a room bot line its owner's pick, joined or hosted", () => {
    const joined = joinedLines([{ seq: 1, id: "e1", at: 1, author: { kind: "bot", id: "tb-1", name: "포키", owner: "jj" }, text: "hi" }], [{ id: "tb-1", name: "포키", color: "", mascotStyle: "icon-11" }]);
    expect(joined[0]).toMatchObject({ mascotStyle: "icon-11" });
    const messages: Message[] = [{ id: "c", role: "bot", kind: "text", text: "hi", at: 3, from: { botId: "tb-1", name: "포키", color: "teal" }, roomEntryId: "e3" }];
    expect(hostLines(messages, [{ id: "tb-1", name: "포키", color: "", owner: "jj", mascotStyle: "icon-11" }])[0]).toMatchObject({ mascotStyle: "icon-11" });
    expect(hostLines(messages)[0]).not.toHaveProperty("mascotStyle");
    const mirrored: Message[] = [{ ...messages[0]!, author: { kind: "bot", id: "tb-1", name: "포키", owner: "jj" } }];
    expect(hostLines(mirrored, [{ id: "tb-1", name: "포키", color: "", owner: "jj", mascotStyle: "icon-11" }])[0]).toMatchObject({ mascotStyle: "icon-11" });
  });

  it("shows the host's full pinned line when the room has it, else the pin's preview", () => {
    const notice = { entryId: "e1", by: "host", at: 1, text: "preview…" };
    expect(roomNoticeText(group({ notice, room: { name: "Room", people: [], joins: [], noticeText: "the whole line" } }))).toBe("the whole line");
    expect(roomNoticeText(group({ notice, room: { name: "Room", people: [], joins: [] } }))).toBe("preview…");
    expect(roomNoticeText(group({ notice, room: { missing: true } }))).toBe("preview…");
  });

  it("selects a joined room by an id no bot or group can have", () => {
    expect(joinedRoomIdOf(joinedSelection("r9"))).toBe("r9");
    expect(joinedRoomIdOf("nova")).toBeNull();
  });
});

describe("room codes", () => {
  it("knows a code by its shape, ignoring the spaces a paste brings", () => {
    expect(looksLikeRoomCode(CODE)).toBe(true);
    expect(looksLikeRoomCode(`  ${CODE}\n`)).toBe(true);
    expect(looksLikeRoomCode("hello")).toBe(false);
    expect(looksLikeRoomCode(CODE.slice(0, -1))).toBe(false);
    expect(looksLikeRoomCode(CODE.replace("wkr1", "wkr2"))).toBe(false);
  });

  it("maps every refusal to one short line", () => {
    expect(joinErrorKey(409, "room-full")).toBe("teamRoom.full");
    expect(joinErrorKey(429, "busy")).toBe("teamRoom.busy");
    expect(joinErrorKey(503, "unavailable")).toBe("teamRoom.unreachable");
    expect(joinErrorKey(403, "removed")).toBe("teamRoom.removed");
    expect(joinErrorKey(403, "removed", true)).toBe("teamRoom.removed");
    for (const [status, error] of [[400, "bad-code"], [401, "wrong-secret"], [401, "too-many-tries"], [403, "forbidden"], [404, "no-invite"], [409, "name-taken"]] as const) {
      expect(joinErrorKey(status, error)).toBe("teamRoom.badCode");
    }
    expect(inviteErrorKey(409)).toBe("teamRoom.phoneOff");
    expect(inviteErrorKey(500)).toBe("errors.request");
  });

  it("joins with the trimmed code and reads a dead link as unreachable", async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ room: view("joined", "connecting") })));
    vi.stubGlobal("fetch", fetch);
    expect(await joinRoom(` ${CODE} `)).toEqual({ room: view("joined", "connecting") });
    expect(JSON.parse(String((fetch.mock.calls[0] as unknown as [string, RequestInit])[1].body))).toEqual({ code: CODE });
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("offline"); }));
    expect(await joinRoom(CODE)).toEqual({ status: 503, error: "" });
  });
});

describe("sending to a room", () => {
  const file = (name: string, type: string, size = 3) => new File([new Uint8Array(size)], name, { type });

  it("accepts room limits independently of bot attachments", () => {
    const image = { name: "photo.png", type: "image/png", size: 100 * 1024 ** 2 };
    expect(filesProblem([image])).toBeNull();
    expect(filesProblem([{ ...image, size: 101 * 1024 ** 2 }])?.key).toBe("teamRoom.tooBig");
    expect(filesProblem([{ name: "plan.pdf", type: "application/pdf", size: 1024 ** 3 }])).toBeNull();
    const files = Array.from({ length: 55 }, () => ({ name: "a.txt", type: "text/plain", size: 1 }));
    expect(filesProblem(files)).toBeNull();
  });

  it.each(["/api/rooms/r1", "/api/joined/rooms/r9"])("carries the reply id to %s", async (base) => {
    const fetch = vi.fn(async (_path: string, _init: RequestInit) => Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetch);
    expect(await sendToRoom(base, "reply", [], "send-0123456789abcdef", "original-entry")).toBeNull();
    expect(JSON.parse(String(fetch.mock.calls[0]![1].body))).toEqual({ text: "reply", sendId: "send-0123456789abcdef", replyToId: "original-entry" });
  });

  it("sends the question a typed answer belongs to, and says when it is closed", async () => {
    const fetch = vi.fn(async (_path: string, _init: RequestInit) => Response.json({ error: "question already settled" }, { status: 409 }));
    vi.stubGlobal("fetch", fetch);
    expect(await sendToRoom("/api/joined/rooms/r9", "the blue one", [], "send-0123456789abcdef", undefined, undefined, undefined, "card-1")).toEqual({ key: "serverErrors.questionSettled" });
    expect(JSON.parse(String(fetch.mock.calls[0]![1].body))).toEqual({ text: "the blue one", sendId: "send-0123456789abcdef", questionId: "card-1" });
  });

  it("refuses too big before any upload and allows more than 50 files", () => {
    const many = Array.from({ length: 55 }, (_, index) => ({ name: `${index}.txt`, size: 1, type: "text/plain" }));
    expect(filesProblem(many)).toBeNull();
    expect(filesProblem([{ name: "huge.png", size: IMAGE_MAX_BYTES + 1, type: "image/png" }])).toEqual({ key: "teamRoom.tooBig", vars: { name: "huge.png" } });
    expect(filesProblem([{ name: "plan.pdf", size: DOCUMENT_MAX_BYTES, type: "application/pdf" }])).toBeNull();
  });

  it("refuses a line past the room's limit before anything leaves this PC", async () => {
    const fetch = vi.fn(async () => Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetch);
    expect(await sendToRoom("/api/joined/rooms/r9", "x".repeat(ROOM_TEXT_MAX + 1), [], "send-0123456789abcdef")).toEqual({ key: "teamRoom.tooLong" });
    expect(fetch).not.toHaveBeenCalled();
    expect(roomTextProblem("x".repeat(ROOM_TEXT_MAX))).toBeNull();
    expect(t("teamRoom.tooLong")).toContain("20,000");
  });

  it.each([4_170, 5_000])("keeps a %i-character line the host cut, and its retry is the same send", async (length) => {
    const text = "x".repeat(length);
    const bodies: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_path: string, init: RequestInit) => (bodies.push(String(init.body)), Response.json({ entry: { id: "e1", text: text.slice(0, 4_000) } }))));
    for (let tries = 0; tries < 2; tries++) expect(await sendToRoom("/api/joined/rooms/r9", text, [], "send-0123456789abcdef")).toEqual({ key: "teamRoom.cut" });
    expect(bodies[1]).toBe(bodies[0]);
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ entry: { id: "e1", text: "a\nb" } })));
    expect(await sendToRoom("/api/joined/rooms/r9", " a\r\nb ", [], "send-0123456789abcdef")).toBeNull();
  });

  it("counts a line as the room stores it", () => {
    expect(roomTextProblem(` ${"x".repeat(ROOM_TEXT_MAX)}\r\n`)).toBeNull();
    expect(roomTextProblem("😀".repeat(ROOM_TEXT_MAX / 2))).toBeNull();
    expect(roomTextProblem(`${"😀".repeat(ROOM_TEXT_MAX / 2)}!`)).toEqual({ key: "teamRoom.tooLong" });
  });

  it("uploads each file, then sends one message with their ids", async () => {
    const paths: string[] = [];
    const bodies: unknown[] = [];
    vi.stubGlobal("fetch", vi.fn(async (path: string, init: RequestInit) => {
      paths.push(path);
      bodies.push(init.body);
      return new Response(JSON.stringify(path.includes("/files?") ? { file: { id: `id-${paths.length}` } } : { ok: true }));
    }));
    expect(await sendToRoom("/api/rooms/r1", "look", [file("a.png", "image/png"), file("b.pdf", "application/pdf")], "send-0123456789abcdef")).toBeNull();
    expect(paths.map((path) => path.split("&")[0])).toEqual(["/api/rooms/r1/files?name=a.png", "/api/rooms/r1/files?name=b.pdf", "/api/rooms/r1/send"]);
    expect(JSON.parse(String(bodies[2]))).toEqual({ text: "look", sendId: "send-0123456789abcdef", fileIds: ["id-1", "id-2"] });
  });

  it("sends text alone without file ids", async () => {
    const bodies: unknown[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_path: string, init: RequestInit) => {
      bodies.push(init.body);
      return new Response(JSON.stringify({ ok: true }));
    }));
    expect(await sendToRoom("/api/joined/rooms/r9", "hi", [], "send-0123456789abcdef")).toBeNull();
    expect(JSON.parse(String(bodies[0]))).toEqual({ text: "hi", sendId: "send-0123456789abcdef" });
  });

  it("names what went wrong and never sends after a refused upload", async () => {
    for (const [status, problem] of [
      [413, { key: "teamRoom.tooBig", vars: { name: "a.png" } }],
      [415, { key: "teamRoom.fileKinds" }],
      [429, { key: "teamRoom.tooFast" }],
      [500, { key: "teamRoom.sendFailed" }],
    ] as const) {
      const fetch = vi.fn(async () => new Response(JSON.stringify({ error: "no" }), { status }));
      vi.stubGlobal("fetch", fetch);
      expect(await sendToRoom("/api/rooms/r1", "", [file("a.png", "image/png")], "send-0123456789abcdef")).toEqual(problem);
      expect(fetch).toHaveBeenCalledTimes(1);
    }
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("offline"); }));
    expect(await sendToRoom("/api/rooms/r1", "hi", [], "send-0123456789abcdef")).toEqual({ key: "teamRoom.sendFailed" });
  });

  it.each([502, 503, 504])("keeps a joined group's file when the relay answers %i for the missing PC", async (status) => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "offline" }, { status })));
    const signal = new AbortController().signal;
    const result = await sendToRoom("/api/joined/rooms/r9", "look", [file("a.png", "image/png")], "send-0123456789abcdef", undefined, undefined, { signal });
    expect(result).toMatchObject({ lost: true, reached: false });
  });

  it("words a group send refused over the host's file as a teammate's upload", async () => {
    const refused = (status: number, body: object) => {
      vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), { status })));
      return request("/api/groups/g/messages", { method: "POST" }).catch(roomFileRefusal);
    };
    expect(await refused(413, { error: "pictures can be up to 100 MB", code: "ROOM_FILE", file: "big.png" })).toBe(t("teamRoom.tooBig", { name: "big.png" }));
    expect(await refused(507, { error: "this room is out of space for files", code: "ROOM_FILE", file: "a.pdf" })).toBe(t("teamRoom.outOfSpace"));
    expect(await refused(400, { error: "at most 50 files per message", code: "ROOM_FILE" })).toBe(t("teamRoom.tooMany"));
    expect(await refused(409, { error: "sendId already belongs to another message" })).toBeNull();
  });

  it("names a rate-limited send", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "rate-limited" }), { status: 429 })));
    expect(await sendToRoom("/api/joined/rooms/r9", "@Wink hi", [], "send-0123456789abcdef")).toEqual({ key: "teamRoom.askLimit" });
  });

  it("uploads only the files a failed send didn't finish when it is retried", async () => {
    const files = [file("a.png", "image/png"), file("b.pdf", "application/pdf")];
    const uploads: string[] = [];
    let failB = true;
    vi.stubGlobal("fetch", vi.fn(async (path: string) => {
      if (!path.includes("/files?")) return Response.json({ ok: true });
      const query = new URLSearchParams(path.split("?")[1]);
      uploads.push(`${query.get("name")} ${query.get("uploadId")}`);
      if (query.get("name") === "b.pdf" && failB) return Response.json({ error: "no" }, { status: 500 });
      return Response.json({ file: { id: `id-${query.get("name")}` } });
    }));
    expect(await sendToRoom("/api/rooms/r1", "look", files, "send-0123456789abcdef")).toEqual({ key: "teamRoom.sendFailed" });
    failB = false;
    expect(await sendToRoom("/api/rooms/r1", "look", files, "send-0123456789abcdef")).toBeNull();
    expect(uploads.map((line) => line.split(" ")[0])).toEqual(["a.png", "b.pdf", "b.pdf"]);
    expect(uploads[2]!.split(" ")[1]).toBe(uploads[1]!.split(" ")[1]);
  });

  it("uploads again once the room no longer has a file it took", async () => {
    const files = [file("a.png", "image/png")];
    let uploads = 0;
    let gone = false;
    vi.stubGlobal("fetch", vi.fn(async (path: string) => {
      if (path.includes("/files?")) return Response.json({ file: { id: `id-${++uploads}` } });
      return gone ? Response.json({ error: "no such file in this room" }, { status: 404 }) : Response.json({ ok: true });
    }));
    expect(await sendToRoom("/api/rooms/r1", "", files, "send-0123456789abcdef")).toBeNull();
    gone = true;
    expect(await sendToRoom("/api/rooms/r1", "", files, "send-0123456789abcdef")).toEqual({ key: "teamRoom.sendFailed" });
    gone = false;
    expect(await sendToRoom("/api/rooms/r1", "", files, "send-0123456789abcdef")).toBeNull();
    expect(uploads).toBe(2);
  });
});
