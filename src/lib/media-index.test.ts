import type { ServerResponse } from "node:http";
import { describe, expect, it, vi } from "vitest";

import type { Message } from "@/state/store";

import { DATA_DIR } from "../../server/config.ts";
import { buildMediaIndex } from "../../server/media-index.ts";
import { withMessageTransaction } from "../../server/message-db.ts";
import { Store } from "../../server/store.ts";
import { createThreadRoutes } from "../../server/thread-routes.ts";

import { mediaKey, messageRefs } from "./chat-media";
import { decodeMedia, loadMedia, mediaMonths, withLive, type MediaWire } from "./media-index";
import { mediaList } from "./media-viewer";
import { linkedFileSrc } from "./show-pane";
import { tapOpen } from "./open-file";
import { chatMedia, roomMedia, type MediaFile } from "./show-media";
import { removeTestData } from "../../server/testing/test-home.ts";

const mock = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("@/lib/api-request", () => ({ request: mock.request }));

const AT = 1_790_000_000;
const file = (key: string, at = 0): MediaFile => ({ key, name: key, at, src: key, image: true });

describe("media index", () => {
  it.each([true, false])("opens a large picture whole in live and indexed Media with inline preview %s", async (inline) => {
    const path = "/photos/lake.png";
    const text = (inline ? '<attached-image path="/att/small.webp" />\n' : "") + `<attached-file path="${path}" size="13000000" preview="/att/small.webp" />`;
    const message = { id: "m1", role: "user" as const, kind: "text" as const, at: AT * 1000, text };
    const wire = await buildMediaIndex("t1", [message]);
    const live = chatMedia("t1", [message]);
    expect(live.map((file) => file.src)).toEqual([linkedFileSrc("t1", path)]);
    expect(decodeMedia("t1", { v: "1", ...wire })).toEqual(live);
  });

  it("opens the hosted group's PDF copies in attachment order, even with equal names", () => {
    const text = ["one", "two"].map((dir) => `<attached-file path="/${dir}/map.pdf" name="map.pdf" />`).join("\n");
    const roomCopies = ["a", "b"].map((id) => ({ id, name: "map.pdf", type: "application/pdf", bytes: 9 }));
    const message: Message = { id: "m1", at: 1, role: "user", kind: "text", text, roomCopies };
    const urls = (line: Message) => chatMedia("t1", [line], "room").map((file) => file.tap?.src);
    expect(urls(message)).toEqual(["/api/rooms/room/files/a", "/api/rooms/room/files/b"]);
    expect(urls({ ...message, roomCopies: roomCopies.slice(1) })).toEqual([undefined, undefined]);
    expect(urls({ ...message, roomCopies: [{ ...roomCopies[0]!, deleted: true }, roomCopies[1]!] })).toEqual(["/api/rooms/room/files/b"]);
  });

  it("draws a hosted group's room files the way its room's own Media list draws them", () => {
    const at = AT * 1000;
    const roomFiles = [
      { id: "p1", name: "image.png", type: "image/png", bytes: 10 },
      { id: "v1", name: "clip.mp4", type: "video/mp4", bytes: 4096 },
    ];
    const text = [{ id: "h1", name: "trip.html", type: "text/plain", bytes: 9 }, { id: "s1", name: "logo.svg", type: "text/plain", bytes: 9 }];
    const page = "/api/rooms/room-1/files/h1/page";
    const drawing = "/api/rooms/room-1/files/s1/page";
    expect(roomMedia("t1", "room-1", text.map((file) => ({ ...file, at })))).toMatchObject([{ src: page, tap: { src: page, path: "trip.html" } }, { src: drawing, image: true }]);
    expect(chatMedia("t1", [{ id: "m1", at, role: "user", kind: "text", text: "", roomFiles: text } as Message], "room-1").map((file) => file.src).sort()).toEqual([page, drawing]);
    const message = { id: "m1", at, role: "user", kind: "text", text: "", roomFiles } as Message;
    const picture = "/api/rooms/room-1/files/p1/preview";
    const clip = "/api/rooms/room-1/files/v1";
    expect(chatMedia("t1", [message], "room-1")).toEqual([
      { key: picture, name: "image.png", at, src: picture, image: true },
      { key: clip, name: "clip.mp4", at, src: clip, size: 4096, video: true, tap: { threadId: "t1", path: "clip.mp4", src: clip, type: "video/mp4" } },
    ]);
    const wire: MediaWire = { v: "1", ids: ["m1", "m1"], at: [AT, AT], kind: "ur", name: ["image.png", "clip.mp4"], ref: [picture, clip], size: [null, 4096], type: ["video/mp4"] };
    expect(decodeMedia("t1", wire)).toEqual(chatMedia("t1", [message], "room-1"));
    // a chat that is no hosted group's has no room to read from
    expect(chatMedia("t1", [message])).toEqual([]);
  });

  it("downloads a page or a drawing whose bytes are neither, from its plain address", () => {
    const at = AT * 1000;
    const roomFiles = ["trip.html", "logo.svg"].map((name, id) => ({ id: `x${id}`, name, type: "application/zip", bytes: 9 }));
    const src = roomFiles.map((file) => `/api/rooms/room-1/files/${file.id}`);
    const live = chatMedia("t1", [{ id: "m1", at, role: "user", kind: "text", text: "", roomFiles } as Message], "room-1");
    for (const files of [roomMedia("t1", "room-1", roomFiles.map((file) => ({ ...file, at }))), live]) {
      expect(files.map((file) => file.src).sort()).toEqual(src);
      expect(files.map((file) => [file.image, tapOpen(file.tap!)])).toEqual([[undefined, "download"], [undefined, "download"]]);
    }
  });

  it("opens a hosted group's room clip by the type its room sniffed, as the room's own list does", () => {
    const at = AT * 1000;
    const recording = { id: "v2", name: "recording.bin", type: "video/mp4", bytes: 4096 };
    const message = { id: "m1", at, role: "user", kind: "text", text: "", roomFiles: [recording] } as Message;
    const [own] = roomMedia("t1", "room-1", [{ ...recording, at }]);
    const live = chatMedia("t1", [message], "room-1");
    expect(live).toEqual([{ ...own, key: own!.src }]);
    expect(tapOpen(live[0]!.tap!)).toBe("video");
    const wire = { v: "1", ids: ["m1"], at: [AT], kind: "r", name: ["recording.bin"], ref: [own!.src!], size: [4096], type: ["video/mp4"] } as MediaWire;
    expect(decodeMedia("t1", wire)).toEqual(live);
  });

  it("draws each entry the way the Media tab drew it from messages", () => {
    const wire: MediaWire = {
      v: "1",
      ids: ["b2", "b2", "b1", "u1", "u1"],
      at: [AT, AT, AT, AT, AT],
      kind: "ullaf",
      name: ["chart.png", "deck.pdf", "shot.png", "abc-1.png", "notes.docx"],
      ref: ["https://example.com/chart.png", "C:\\w\\deck.pdf", "C:\\w\\shot.png", "", "C:\\att\\notes.docx"],
      size: [null, 300, null, null, 2048],
    };
    const at = AT * 1000;
    const deck = linkedFileSrc("t1", "C:\\w\\deck.pdf");
    const shot = linkedFileSrc("t1", "C:\\w\\shot.png");
    expect(decodeMedia("t1", wire)).toEqual([
      { key: "https://example.com/chart.png", name: "chart.png", at, src: "https://example.com/chart.png", image: true },
      { key: deck, name: "deck.pdf", at, src: deck, path: "C:\\w\\deck.pdf", size: 300, tap: { threadId: "t1", path: "C:\\w\\deck.pdf" } },
      { key: shot, name: "shot.png", at, src: shot, path: "C:\\w\\shot.png", image: true, tap: { threadId: "t1", path: "C:\\w\\shot.png" } },
      { key: "/api/attachments/abc-1.png", name: "abc-1.png", at, src: "/api/attachments/abc-1.png", image: true, retryPicture: true },
      { key: "C:\\att\\notes.docx", name: "notes.docx", at, src: linkedFileSrc("t1", "C:\\att\\notes.docx"), path: "C:\\att\\notes.docx", size: 2048, tap: { threadId: "t1", path: "C:\\att\\notes.docx" } },
    ]);
  });

  it("draws a picture an AI got as a file from the chat's saved pictures, which the person's other PCs have", () => {
    const at = AT * 1000;
    const name = "0f0e0d0c-0b0a-4000-8000-000000000001.png";
    const sent = (path: string, more = "") => chatMedia("t1", [{ id: "u1", at, role: "user", kind: "text", text: `look\n<attached-file path="${path}" name="cat.png" size="9" type="image/png"${more} />` } as Message]);
    const src = `/api/attachments/${name}`;
    const saved = [{ key: src, name: "cat.png", at, src, image: true, retryPicture: true }];
    expect(sent(`C:\\Users\\me\\.orbit\\attachments\\${name}`)).toEqual(saved);
    expect(sent("C:\\pics\\cat.png", ` preview="C:\\Users\\me\\.orbit\\attachments\\${name}"`)).toEqual(saved);
    // no copy in the chat, whatever its name: only the PC that has the file shows it
    for (const path of ["C:\\pics\\cat.png", `C:\\pics\\${name}`]) expect(sent(path)).toMatchObject([{ src: linkedFileSrc("t1", path), path, image: true }]);
  });

  it("finds the same pictures the transcript shows", () => {
    const messages: Message[] = [
      { id: "u1", at: 1, role: "user", kind: "text", text: 'look\n<attached-image path="C:\\att\\abc-1.png" />\n<attached-image path="C:\\att\\abc-4.png" name="shop.png" />\n<attached-image path="C:\\att\\not an id.png" />' },
      { id: "s1", at: 2, role: "bot", kind: "screen", image: "C:\\att\\screen-2.webp" },
      { id: "b1", at: 3, role: "bot", kind: "text", text: "![a](/api/attachments/abc-3.png) ![](https://example.com/x/y.jpg?s=1) ![nope](javascript:alert(1)) ![data](data:image/png;base64,AAAA) ![b][ref] ![file](/api/threads/t1/linked-file?path=C%3A%5Cw%5Cplot.png)\n\n[ref]: https://example.com/ref.gif" },
      { id: "b2", at: 4, role: "bot", kind: "text", text: "![gone](/api/attachments/gone.png)", summarized: true },
    ];
    const found = messages.map((message) => {
      const pictures = messageRefs(message).filter((ref) => ref.kind === "a" || ref.kind === "s" || ref.kind === "u").map((ref) => ({ src: mediaKey("t1", ref), name: ref.name }));
      expect(pictures).toEqual(mediaList([message]).map(({ src, name }) => ({ src, name })));
      return pictures.length;
    });
    expect(found).toEqual([2, 1, 4, 0]);
  });

  it("lists a long chat's oldest picture in the first answer", async () => {
    removeTestData(DATA_DIR);
    const store = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
    const { threadId } = store.createBot({}, { seedMessages: false });
    store.appendMessage(threadId, { role: "bot", kind: "text", text: "[old.png](C:\\w\\old.png)" });
    withMessageTransaction(() => {
      for (let n = 0; n < 1_000; n++) store.appendMessage(threadId, { role: "user", kind: "text", text: `note ${n}` });
    });
    store.appendMessage(threadId, { role: "bot", kind: "text", text: "[new.png](C:\\w\\new.png)" });
    const route = createThreadRoutes({ dataDir: DATA_DIR, store, threadSyncGate: { enabled: false }, pullSyncedThread: vi.fn() } as unknown as Parameters<typeof createThreadRoutes>[0]);
    mock.request.mockImplementation(async (path: string) => {
      let body = "";
      const res = { writeHead: () => {}, end: (text: string) => { body = text; } } as unknown as ServerResponse;
      await route.media(res, ["", threadId] as RegExpMatchArray, new URL(path, "http://localhost"));
      return JSON.parse(body);
    });

    const { files } = await loadMedia(threadId);

    expect(files.map((each) => each.name)).toEqual(["new.png", "old.png"]);
  });

  it("keeps the same list while the open chat gains nothing new", () => {
    const index = [file("b"), file("a")];
    expect(withLive(index, [file("b")])).toBe(index);
    const grown = withLive(index, [file("c"), file("b")]);
    expect(grown.map((each) => each.key)).toEqual(["c", "b", "a"]);
    expect(withLive(index, [file("c"), file("b")])).toBe(grown);
    expect(withLive(index, [])).toBe(index);
  });

  it("groups by month, newest first, named in English and Korean", () => {
    const files: MediaFile[] = [
      file("late.png", new Date(2026, 10, 20).getTime()),
      { key: "notes.pdf", name: "notes.pdf", at: new Date(2026, 10, 2).getTime() },
      file("early.png", new Date(2026, 9, 31).getTime()),
    ];
    const months = mediaMonths(files, "en");
    expect(months.map((month) => [month.label, month.images.map((each) => each.key), month.files.map((each) => each.key)])).toEqual([
      ["November 2026", ["late.png"], ["notes.pdf"]],
      ["October 2026", ["early.png"], []],
    ]);
    expect(mediaMonths(files, "ko").map((month) => month.label)).toEqual(["2026년 11월", "2026년 10월"]);
  });
});
