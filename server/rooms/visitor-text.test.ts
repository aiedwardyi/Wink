import { mkdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { DATA_DIR } from "../config.ts";
import { removeTestData } from "../testing/test-home.ts";
import { closeRoomsDb, createRoom } from "./db.ts";
import { closeInvitesDb, shortRoomCode } from "./invites.ts";
import { visitorText } from "./visitor-text.ts";

const close = () => {
  closeInvitesDb();
  closeRoomsDb();
};

beforeEach(() => {
  close();
  removeTestData(DATA_DIR);
  mkdirSync(DATA_DIR, { recursive: true });
});
afterEach(close);

it.each([
  ["Saved to C:\\Users\\edward\\Clients\\Acme\\menu.png", "Saved to menu.png"],
  ["C:/Users/Edward Yi/My Documents/plan v2.docx is ready", "plan v2.docx is ready"],
  ["C:\\Clients\\Acme, Inc\\plan.docx", "plan.docx"],
  ["C:\\Program Files (x86)\\Wink\\wink.exe", "wink.exe"],
  ['{"file":"C:\\\\Users\\\\edward\\\\a.txt"}', '{"file":"a.txt"}'],
  ["Look at C:\\work\\a.txt and C:\\work\\b.txt", "Look at a.txt and b.txt"],
  ["[menu](C:\\Users\\edward\\menu.pdf) and src/b.ts", "[menu](menu.pdf) and src/b.ts"],
  ["![menu](<C:/Users/edward/My Menu/menu v2.png>)", "![menu](<menu v2.png>)"],
  ["the folder C:\\Users\\edward\\Acme\\ is full", "the folder Acme is full"],
  ["\\\\nas\\clients\\Acme\\offer.pdf", "offer.pdf"],
  ["\\\\?\\C:\\Users\\edward\\offer.pdf", "offer.pdf"],
  ["file:///C:/Users/edward/offer.pdf", "offer.pdf"],
  ["file:///Users/edward/offer.pdf", "offer.pdf"],
  ["vscode://file/c:/Users/edward/app.ts:12:4", "vscode://file/app.ts:12:4"],
  ["~/Desktop/Acme/offer.pdf", "offer.pdf"],
  ["$HOME/Acme/offer.pdf, %APPDATA%\\Wink\\x.json and $env:USERPROFILE\\Acme\\y.txt", "offer.pdf, x.json and y.txt"],
  ["/Users/edward/Secret Client/offer.pdf", "offer.pdf"],
  ["path:/home/edward/acme/offer.pdf", "path:offer.pdf"],
  ["in /home/edward/acme/a.txt and src/b.ts", "in a.txt and src/b.ts"],
  ["/c/Users/edward/acme/a.txt", "a.txt"],
  ["/mnt/c/Users/edward/acme/a.txt", "a.txt"],
  ["C:/Users/user/Desktop/메뉴/메뉴판.pdf를 확인/수정했어요", "메뉴판.pdf를 확인/수정했어요"],
  ["open http://127.0.0.1:8091/api/file?path=C%3A%5CUsers%5Cedward%5Ca.png", "open http://127.0.0.1:8091/api/file"],
])("keeps only the last part of a full path: %s", (text, read) => {
  expect(visitorText(text)).toBe(read);
});

it.each([
  "Changed src/App.tsx, server/rooms/door.ts and ./a/b.ts",
  "Yes and/or no, 24/7, 5/10, ~5/10, $5/month, 1:30",
  "https://example.com/home/products?id=4#top and http://localhost:5173/menu",
  "The route /api/users/list and /pricing/plans",
  "C: is full, a:b, x \\\\ y",
  "메뉴판을 만들었어요. 확인/수정 부탁해요",
])("leaves other words alone: %s", (text) => {
  expect(visitorText(text)).toBe(text);
});

it("masks keys, tokens and this PC's live group code", async () => {
  const key = `sk-ant-${"a1B2".repeat(8)}`;
  const { id } = createRoom("Team");
  await shortRoomCode(id, async () => ({ code: "K7PQ2MXA", exp: Date.now() + 86_400_000 * 7 }));
  const read = visitorText(`key ${key}, code K7PQ2MXA or k7pq2mxa, wkr1:abc.wink.test:x.wki_${"b".repeat(43)}, coupon SUMMER25`);
  for (const secret of [key, "K7PQ2MXA", "k7pq2mxa", "b".repeat(43)]) expect(read).not.toContain(secret);
  expect(read).toContain("coupon SUMMER25");
});

it("reads a very long line of slashes at once", () => {
  const start = performance.now();
  visitorText("C:\\a ".repeat(4_000) + "~/".repeat(8_000) + "\\\\".repeat(4_000) + "(".repeat(8_000));
  expect(performance.now() - start).toBeLessThan(500);
});

it("asks for the live group codes once a text, however many words look like one", () => {
  const text = "people ABCDEF BUTTON projects 222222 ".repeat(200);
  visitorText(text);
  const asked = vi.spyOn(DatabaseSync.prototype, "prepare");
  visitorText(text);
  expect(asked.mock.calls.length).toBe(1);
  asked.mockRestore();
});
