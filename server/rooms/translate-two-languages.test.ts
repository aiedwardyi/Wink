import { mkdirSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR } from "../config.ts";
import { json } from "../http-helpers.ts";
import type { GroupRecord } from "../store.ts";
import { appendRoomEntry, closeRoomsDb, createRoom, type RoomAuthor } from "./db.ts";
import { addJoinedEntries, closeJoinedDb, saveJoined } from "./joined.ts";
import { translateRoute } from "./translate.ts";

const bot: RoomAuthor = { kind: "bot", id: "b1", name: "Robin" };
const viewer = { id: "me", name: "Hana" };
const groups: GroupRecord[] = [];
const generateText = vi.fn(async (_prompt: string) => "");
const instances = [{ driverKind: "other", enabled: true, generateText }];
let server: Server;
let base: string;
let roomId: string;

beforeAll(async () => {
  mkdirSync(DATA_DIR, { recursive: true });
  server = createServer(async (req, res) => {
    if (await translateRoute(req, res, req.method!, req.url!, { store: { groups }, instances, hostName: viewer.name })) return;
    json(res, 404, { error: "not found" });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  // SAFETY: a server listening on a TCP port has an AddressInfo.
  base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
});

afterEach(() => { closeRoomsDb(); closeJoinedDb(); });
afterAll(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); });

const ko = "회의 자료를 모두 보냈어요. 내일 아침에 확인해 주세요.";
const en = "I sent all the meeting notes. Please check them tomorrow morning.";
const both = ko + "\n\n" + en;
/** The same again in other words, as a translator gives the other half back. */
const again = {
  en: "I've sent over all the materials for the meeting. Please take a look at them tomorrow morning.",
  ko: "회의 자료를 전부 보내 드렸습니다. 내일 아침에 확인 부탁드립니다.",
};

describe.each(["hosted", "joined"])("%s Auto translate", (side) => {
  const joined = side === "joined";
  const send = async (method: string, body: { auto?: boolean; lang?: string; ids?: string[] }, entryId?: string) => {
    const room = base + (joined ? "/api/joined/rooms/" : "/api/rooms/") + roomId;
    const path = room + (entryId ? "/entries/" + entryId : "") + "/translate";
    const response = await fetch(path, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    expect(response.status).toBe(200);
    // SAFETY: what translateRoute answers.
    return (await response.json()) as { wanted: string[]; lines: { [id: string]: { text: string; shown: boolean } } };
  };
  const say = (text: string, author = bot) => {
    const entry = appendRoomEntry(roomId, { author, text }, Date.now() + 60_000);
    if (joined) addJoinedEntries(roomId, [entry]);
    return entry.id;
  };

  beforeEach(async () => {
    roomId = createRoom("Planning").id;
    groups.length = 0;
    if (joined) saveJoined(roomId, "unreachable.example", viewer, "guest-key");
    else groups.push({
      id: "group", name: "Planning", threadId: "thread", hosted: { roomId }, memberIds: [bot.id],
      defaultResponder: { kind: "mentions" }, bulletin: "", unread: false, createdAt: Date.now(),
    });
    expect(await send("PUT", { auto: true })).toEqual({ available: true, auto: true });
  });

  describe.each(["en", "ko"])("reading in %s", (lang) => {
    const english = lang === "en";
    const source = english ? ko : en;
    const answer = english ? en : ko;
    const look = (id: string) => send("POST", { lang, ids: [id] });
    const open = async (id: string) => {
      const { wanted, lines } = await look(id);
      const shown = wanted.length ? (await send("POST", { lang, ids: wanted, auto: true })).lines : lines;
      return { wanted, shown, asks: generateText.mock.calls.length };
    };

    beforeEach(() => { generateText.mockReset().mockResolvedValue(answer); });

    it.each([
      ["Korean first", both, again.en + "\n\n" + en, ko + "\n\n" + again.ko],
      ["English first", en + "\n\n" + ko, en + "\n\n" + again.en, again.ko + "\n\n" + ko],
      ["one line break", ko + "\n" + en, again.en + "\n" + en, ko + "\n" + again.ko],
      ["one line break in reverse", en + "\n" + ko, en + "\n" + again.en, again.ko + "\n" + ko],
      ["a list", "- 파일을 열어 주세요.\n- 표를 확인해 주세요.\n\n- Open the file.\n- Check the table.",
        "- Please open the file.\n- Please check the table.\n\n- Open the file.\n- Check the table.", "- 파일을 열어 주세요.\n- 표를 확인해 주세요.\n\n- 파일을 열어 보세요.\n- 표를 확인해 보세요."],
      ["a link", "여기에서 자료를 확인해 주세요. https://example.org/files\n\nPlease check the documents here. https://example.org/files",
        "Please check the materials here. https://example.org/files\n\nPlease check the documents here. https://example.org/files", "여기에서 자료를 확인해 주세요. https://example.org/files\n\n여기서 문서를 확인해 주세요. https://example.org/files"],
      ["a member name", "Hana님, " + both, "Hana, " + again.en + "\n\n" + en, "Hana님, " + ko + "\n\n" + again.ko],
      ["a short reply", "네!\nYes!", "Yes!\nYes!", "네!\n네!"],
      ["one version far longer", "축하해!\nCongratulations!", "Congratulations!\nCongratulations!", "축하해!\n축하해!"],
      ["a report of several lines",
        "배포가 끝났어요. 사이트를 열어서 새 메뉴를 확인해 주세요.\n- 사진 4장이 새로 올라갔어요.\n- 예약 버튼은 휴대폰에서도 잘 보여요.\n\nThe deploy is done. Open the site and check the new menu.\n- 4 new photos are up.\n- The booking button shows well on phones too.",
        "Deployment is finished. Please open the site and look at the new menu.\n- 4 photos have been newly uploaded.\n- The booking button is also clearly visible on mobile phones.\n\nThe deploy is done. Open the site and check the new menu.\n- 4 new photos are up.\n- The booking button shows well on phones too.",
        "배포가 끝났어요. 사이트를 열어서 새 메뉴를 확인해 주세요.\n- 사진 4장이 새로 올라갔어요.\n- 예약 버튼은 휴대폰에서도 잘 보여요.\n\n배포가 완료되었습니다. 사이트를 열고 새 메뉴를 확인하세요.\n- 새 사진 4장이 올라갔습니다.\n- 예약 버튼이 휴대폰에서도 잘 보입니다."],
    ])("leaves both versions from a bot alone with %s", async (_label, text, inEnglish, inKorean) => {
      const id = say(text);
      generateText.mockResolvedValue(english ? inEnglish : inKorean);
      expect(await open(id)).toEqual({ wanted: [id], shown: {}, asks: 1 });
      closeRoomsDb();
      closeJoinedDb();
      expect(await open(id)).toEqual({ wanted: [], shown: {}, asks: 1 });
    });

    it("leaves both versions alone when the AI only repeats one of them", async () => {
      const id = say(both);
      generateText.mockResolvedValue(answer + "\n" + answer);
      expect((await open(id)).shown).toEqual({});
      expect(await look(id)).toEqual({ lines: {}, wanted: [] });
    });

    it("leaves both versions alone among other messages", async () => {
      const pair = say(both), plain = say(source);
      generateText.mockImplementation(async (prompt) => {
        const [first, second] = [...prompt.matchAll(/^<(m_\w+)>$/gm)].map(([, tag]) => tag);
        return `<${first}>\n${again[english ? "en" : "ko"]}\n\n${answer}\n</${first}>\n<${second}>\n${answer}\n</${second}>`;
      });
      const wanted = [pair, plain];
      expect((await send("POST", { lang, ids: wanted, auto: true })).lines).toEqual({ [plain]: { text: answer, shown: true } });
      expect(await send("POST", { lang, ids: wanted })).toEqual({ lines: { [plain]: { text: answer, shown: true } }, wanted: [] });
      expect(generateText).toHaveBeenCalledTimes(1);
    });

    it.each([
      ["a heading above it", english ? "Next steps\n백업을 확인하세요." : "다음 할 일\nCheck the backup.", english ? "Next steps\nCheck the backup." : "다음 할 일\n백업을 확인하세요."],
      ["another fact above it", english ? "Build failed.\n다시 시도하지 마세요." : "예약 완료.\nBring a passport.", english ? "Build failed.\nDo not retry." : "예약 완료.\n여권을 지참하세요."],
      ["another fact on the same topic", english ? "The backup finished at 3 AM.\n백업 서버의 디스크가 거의 찼습니다." : "백업 서버의 디스크가 거의 찼습니다.\nThe backup finished at 3 AM.",
        english ? "The backup finished at 3 AM.\nThe backup server's disk is almost full." : "백업 서버의 디스크가 거의 찼습니다.\n백업이 새벽 3시에 끝났습니다."],
      ["another number", english ? "Order 1042 was shipped.\n주문 1043도 발송되었습니다." : "주문 1043이 발송되었습니다.\nOrder 1042 was shipped.",
        english ? "Order 1042 was shipped.\nOrder 1043 was shipped too." : "주문 1043이 발송되었습니다.\n주문 1042가 발송되었습니다."],
      ["a warning the other language turns around", english ? "예산이 승인되지 않았습니다.\nThe budget was approved." : "The budget was not approved.\n예산이 승인되었습니다.",
        english ? "The budget was not approved.\nThe budget was approved." : "예산이 승인되지 않았습니다.\n예산이 승인되었습니다."],
      ["a warning in one word the other language turns around", english ? "사진을 지우면 안됩니다.\nDelete the photos." : "You must not delete the photos.\n사진을 지우세요.",
        english ? "You must not delete the photos.\nDelete the photos." : "사진을 지우면 안됩니다.\n사진을 지우세요."],
      ["a deadline the other language leaves out", english ? "정오까지 사진을 올려 주세요.\nPlease upload the photos." : "Please upload the photos by noon.\n사진을 올려 주세요.",
        english ? "Please upload the photos by noon.\nPlease upload the photos." : "정오까지 사진을 올려 주세요.\n사진을 올려 주세요."],
      ["one more line in only one language", english ? both + "\n로그인은 아직 안 됩니다." : both + "\nSigning in does not work yet.",
        english ? again.en + "\n\n" + en + "\nSigning in does not work yet." : ko + "\n\n" + again.ko + "\n로그인은 아직 안 됩니다."],
    ])("translates a bot message with %s", async (_label, text, translated) => {
      const id = say(text);
      generateText.mockResolvedValue(translated);
      expect((await open(id)).shown).toEqual({ [id]: { text: translated, shown: true } });
    });

    it("translates both versions on a tap that comes while Auto asks", async () => {
      const id = say(both);
      let auto!: (answer: string) => void;
      generateText.mockImplementationOnce(() => new Promise((resolve) => { auto = resolve; }));
      const opened = open(id);
      await vi.waitFor(() => expect(generateText).toHaveBeenCalledTimes(1));
      const tapped = send("POST", { lang }, id);
      // the tap waits for the ask under way
      await look(id);
      auto(again[english ? "en" : "ko"] + "\n\n" + answer);
      expect(await tapped).toEqual({ text: answer });
      await opened;
      expect((await look(id)).lines).toEqual({ [id]: { text: answer, shown: true } });
    });

    it.each([
      ["just the other language", source],
      ["a short word", english ? "회의는 Zoom으로 진행할 예정이에요." : "Please click 확인 to accept the invitation."],
      ["a link", source + "\n" + (english ? "https://example.org/notes" : "https://example.org/회의자료")],
      ["code", source + "\n" + (english ? "`const ready = true`" : "`const 준비 = true`")],
      ["a file name", source + "\n" + (english ? "meeting-notes.pdf" : "회의자료.pdf")],
      ["a short remark above a long quote", (english ? "Good idea!" : "좋네요!") + "\n\n> " + source + " " + source],
      ["a question above a short quote", english ? "What does this mean?\n\n> 접근이 거부되었습니다." : "이게 뭐죠?\n\n> Access denied."],
      ["a product name above it", english ? "GitHub\n연결 실패" : "GitHub\nConnection failed"],
    ])("still translates a bot message with %s", async (_label, text) => {
      const id = say(text);
      expect(await open(id)).toEqual({ wanted: [id], shown: { [id]: { text: answer, shown: true } }, asks: 1 });
      expect(generateText.mock.calls[0]![0]).toContain(text);
    });

    it("does not count a name as words of its language", async () => {
      const named = { ...bot, name: "이서연" };
      const asked = say("이서연님\nPlease try again.", named);
      generateText.mockResolvedValue("이서연님\n다시 시도해 주세요.");
      expect((await open(asked)).shown).toEqual(english ? {} : { [asked]: { text: "이서연님\n다시 시도해 주세요.", shown: true } });
      const pair = say("이서연님, 회의 자료를 보냈어요.\n이서연, I sent the meeting notes.", named);
      generateText.mockClear().mockResolvedValue(english ? "이서연, I've sent the meeting notes.\n이서연, I sent the meeting notes." : "이서연님, 회의 자료를 보냈어요.\n이서연님, 회의 자료를 보냈습니다.");
      expect(await open(pair)).toEqual({ wanted: [pair], shown: {}, asks: 1 });
    });

    it("still translates a teammate's own two paragraphs", async () => {
      const id = say(both, { kind: "person", id: "p2", name: "Mina" });
      expect(await open(id)).toEqual({ wanted: [id], shown: { [id]: { text: answer, shown: true } }, asks: 1 });
    });

    it("leaves the reader's own message alone", async () => {
      const id = say(source, joined ? { kind: "person", ...viewer } : { kind: "host", id: "host", name: viewer.name });
      expect(await open(id)).toEqual({ wanted: [], shown: {}, asks: 0 });
    });

    it("honors a tap on Translate for both versions from a bot", async () => {
      const id = say(both);
      await look(id);
      expect(await send("POST", { lang }, id)).toEqual({ text: answer });
      expect(generateText).toHaveBeenCalledTimes(1);
    });

    it("shows the saved translation of both versions after a restart", async () => {
      const id = say(both);
      expect(await send("POST", { lang }, id)).toEqual({ text: answer });
      closeRoomsDb();
      closeJoinedDb();
      generateText.mockClear();
      expect(await open(id)).toEqual({ wanted: [], shown: { [id]: { text: answer, shown: true } }, asks: 0 });
    });
  });
});
