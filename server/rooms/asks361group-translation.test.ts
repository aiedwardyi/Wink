import { mkdirSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR } from "../config.ts";
import type { GroupRecord, Message } from "../store.ts";
import { closeRoomsDb, createRoom, type RoomAuthor } from "./db.ts";
import { addJoinedEntries, closeJoinedDb, saveJoined } from "./joined.ts";
import { translateRoute } from "./translate.ts";

afterEach(() => { closeRoomsDb(); closeJoinedDb(); });

const forms = "Please scan the signed form.";
const mail = "서명한 양식을 이메일로 보내세요.";
const send = "Email the signed form.";
const scan = "서명한 양식을 스캔하세요.";

describe.each(["host", "member"])("Auto translate for a %s", (side) => {
  it.each([
    ["en", "two paragraphs", scan + "\n\n" + forms, forms + "\n\n" + forms, "same", false],
    ["ko", "two paragraphs", scan + "\n\n" + forms, scan + "\n\n" + scan, "same", false],
    ["en", "one line", scan + " / " + forms, forms + " / " + forms, "same", false],
    ["ko", "one line", scan + " / " + forms, scan + " / " + scan, "same", false],
    ["en", "two actions", forms + "\n" + mail, forms + "\n" + send, "new", true],
    ["ko", "two actions", forms + "\n" + mail, scan + "\n" + mail, "new", true],
    ["en", "a correction", "Do not delete the backup.\n백업을 삭제하세요.", "Do not delete the backup.\nDelete the backup.", "", true],
    ["en", "the end of a warning", "Do not delete the backup.\n백업을 삭제하세요.", "Delete the backup.", "new", true],
    ["en", "different numbers", "Scan form 7.\n양식 8을 스캔하세요.", "Scan form 7.\nScan form 8.", "same", true],
  ] as const)("%s: %s, then reopen and tap", async (lang, _case, text, answer, mark, shown) => {
    mkdirSync(DATA_DIR, { recursive: true });
    const roomId = createRoom("Fern").id;
    const author: RoomAuthor = { kind: "bot", id: "m1", name: "Finch" };
    const groups: GroupRecord[] = [{
      id: "garden", name: "Fern", threadId: "t", memberIds: [author.id], hosted: { roomId },
      createdAt: Date.now(), bulletin: "", unread: false, defaultResponder: { kind: "mentions" },
    }];
    const joined = side === "member";
    if (joined) saveJoined(roomId, "garden.invalid", { id: "p", name: "Kori" }, "stand-in");
    const id = joined ? "entry" : "m-reply";
    const generateText = vi.fn(async (): Promise<string> => answer);
    if (mark) generateText.mockResolvedValueOnce(`[[${mark}]]\n${answer}`);
    const path = (joined ? "/api/joined/rooms/" : "/api/rooms/") + roomId;
    let row: Message | undefined;
    const call = async (method: string, body: object, tap = false) => {
      const req = Readable.from([JSON.stringify(body)]) as IncomingMessage;
      const end = vi.fn(), writeHead = vi.fn();
      const route = path + (tap ? "/entries/" + id : "") + "/translate";
      await translateRoute(req, { end, writeHead } as unknown as ServerResponse, method, route, {
        store: { groups, row: () => row }, instances: [{ driverKind: "other", enabled: true, generateText }],
      });
      expect(writeHead.mock.calls[0]?.[0]).toBe(200);
      return JSON.parse(end.mock.calls[0]![0]);
    };
    await call("PUT", { auto: true });
    const at = Date.now() + 1;
    if (joined) addJoinedEntries(roomId, [{ seq: 1, id, at, text, author }]);
    else row = { id: "reply", at, role: "bot", kind: "text", text, from: { botId: author.id, name: author.name, color: "blue" } };
    const look = { lang, ids: [id] };
    expect((await call("POST", look)).wanted).toEqual([id]);
    const first = (await call("POST", { ...look, auto: true })).lines;
    closeRoomsDb();
    closeJoinedDb();
    const reopened = await call("POST", look);
    expect(reopened).toEqual({ lines: first, wanted: [] });
    expect(await call("POST", { lang }, true)).toEqual({ text: answer });
    expect(first).toEqual(shown ? { [id]: { text: answer, shown: true } } : {});
  });
});
