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
  ["see '/Users/sam/acme.com clients/BigCorp/contract.pdf' or \`C:/Users\\하나@팀.kr/큰 회사\\plan.md\`", "see 'contract.pdf' or \`plan.md\`"],
  ["> /Users\\sam.lee\\Customers/offer.pdf and /home/팀.별/price.md", "> offer.pdf and price.md"],
  ["see /Users/sam.lee/Clients/BigCorp/", "see "],
  ["see /사업 팀/고객사.서울/자료/계획.pdf", "see 계획.pdf"],
  ["see /data/team/project/contract.pdf", "see contract.pdf"],
  ["see /Users/sam/acme.com and clients/contract.pdf", "see contract.pdf"],
  ["see /Users/sam/축하합니다. 팀/계약서.pdf", "see 계약서.pdf"],
  ["see /Users/sam/Team A /BigCorp/contract.pdf", "see contract.pdf"],
  ["See /home/sam/Acme (Korea (HQ))/draft.pdf", "See draft.pdf"],
  ["See /home/sam/Acme.com and docs/draft.md", "See draft.md"],
  ["See /home/sam/Acme.com and src/menu.ts", "See menu.ts"],
  ["Photos /Users/hana/dog.jpg & /Users/hana/cat.jpg", "Photos dog.jpg & cat.jpg"],
  ["메뉴 /Users/sam/팀/계획.pdf를 확인/수정했어요.", "메뉴 계획.pdf를 확인/수정했어요."],
  ["see /Users/sam/acme.com clients/BigCorp/ (older files)", "see  (older files)"],
  ["Photos /Users/hana/dog.jpg + /Users/hana/cat.jpg", "Photos dog.jpg + cat.jpg"],
  ["See /home/sam/acme.com /BigCorp/menu.png", "See menu.png"],
  ["See '/home/sam/team/a.txt' and '/Users/kim/Big Corp/b.pdf'", "See 'a.txt' and 'b.pdf'"],
  ["See C:\\Program Files (x86)\\Docs\\a.pdf and /home/sam/Home/b.pdf", "See a.pdf and b.pdf"],
  ["Look at /home/kim/a.txt /Users/lee/b.doc", "Look at a.txt b.doc"],
  ["See /home/sam/a.txt and src/b.ts.", "See a.txt and src/b.ts."],
  ["See /home/민준/Archive/Trip 100.pdf and src/b.ts.", "See Trip 100.pdf and src/b.ts."],
  ["See /Users/lee/Sample 1.png or src/example.ts", "See Sample 1.png or src/example.ts"],
  ["See /home/sam/a.txt or /home/kim/b.txt.", "See a.txt or b.txt."],
  ["Saved /home/sam/team/a.pdf, /Users/kim/BigCorp/b.txt", "Saved a.pdf, b.txt"],
  ["See '/home/sam/Acme (UK)/a.txt' and src/b.ts.", "See 'a.txt' and src/b.ts."],
  ["\\\\공유 서버/고객.팀/BigCorp\\계약.pdf", "계약.pdf"],
  ["file:///Users/sam/Acme Ltd./Reports/report.txt", "report.txt"],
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
  "a.txt and src/b.ts",
  "Yes and/or no, 24/7, 5/10, ~5/10, $5/month, 1:30",
  "https://example.com/home/products?id=4#top and http://localhost:5173/menu",
  "The route /api/users/list and /pricing/plans",
  "C: is full, a:b, x \\\\ y",
  "메뉴판을 만들었어요. 확인/수정 부탁해요",
  "사진/영상 및 음악/문서를 확인해요.",
])("leaves other words alone: %s", (text) => {
  expect(visitorText(text)).toBe(text);
});

it("starts at the beginning after a web link in this or the previous message", () => {
  const url = "https://example.test/open?path=%2Fhome%2Fsam%2Fmenu.pdf";
  expect.soft(visitorText(`${url} /home/sam/Our Team/note.txt`)).toBe("https://example.test/open note.txt");
  expect(visitorText("/Users/lee/Documents/notes.pdf")).toBe("notes.pdf");
});

it("keeps just the file after dotted folders, even with spaces", () => {
  for (const path of [
    "/Users/edward/Library/CloudStorage/GoogleDrive-edward@acme.com/My Drive/Clients/BigCorp/contract.pdf",
    "/home/edward/acme.com/clients/bigcorp/secret-deal.pdf",
    "/Users/edward/.config/wink/customers/harbor-cafe/notes.md",
    "~/.claude/projects/-Users-edward-clients-bigcorp/session.jsonl",
    "C:/Users/edward/Dropbox.old/Clients/Harbor/prices.xlsx",
    "/Users/sam.lee/Documents/Clients/BigCorp/contract.pdf",
    "/Users/sam/acme.com clients/BigCorp/contract.pdf",
  ]) expect.soft(visitorText(`The file is ${path}`)).toBe(`The file is ${path.split("/").pop()}`);
});

it("keeps sentences and hides folders across 5,000 lines", () => {
  const roots = ["/Users/", "C:\\", "/home/", "~/", "\\\\server\\", "file:///Users/", "C:/", "$HOME/"];
  const folders = ["sam.lee", "acme.com clients", ".config", "박 민준", "영업@acme.kr", "a.txt and more", "My Drive", "Events (2025 (Final))", "Drafts. @acme"];
  const failures = [];
  for (let i = 0; i < 2_500; i++) {
    const words = `See a${i}.txt and src/b.ts`;
    const file = `plan ${i}.pdf`;
    const path = roots[i % roots.length] + [folders[i % folders.length], "BigCorp", file].join(["/", "\\", "/\\"][i % 3]);
    const line = `${words} in "${path}"`;
    if (visitorText(words) !== words || visitorText(line) !== `${words} in "${file}"`) failures.push(i);
  }
  expect(failures.length).toBe(0);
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
