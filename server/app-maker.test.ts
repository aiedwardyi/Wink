import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

import { appMakerLine, appMakerId, isAppMakerSend, makeLine } from "../shared/app-maker.ts";
import { appMakerNames, withAppMakerNames } from "./app-maker.ts";
import { DATA_DIR } from "./config.ts";
import { removeTestData } from "./testing/test-home.ts";

const desktop = join(DATA_DIR, "Desktop");
const downloads = join(DATA_DIR, "Downloads");

afterEach(() => {
  vi.restoreAllMocks();
  removeTestData(desktop);
  removeTestData(downloads);
});

it("uses only the 120 newest top-level names, marking folders and trimming shortcut extensions", async () => {
  mkdirSync(desktop, { recursive: true });
  for (let n = 0; n < 121; n++) {
    const file = join(desktop, n + ".txt");
    writeFileSync(file, "private contents");
    utimesSync(file, 7000 - n, 7000 - n);
  }
  mkdirSync(join(desktop, "사진"));
  writeFileSync(join(desktop, "사진", "private.jpg"), "private");
  const link = join(desktop, "Photo editor.LNK");
  writeFileSync(link, "private path");
  utimesSync(link, 8000, 8000);
  const names = await appMakerNames(desktop, undefined);
  expect(names.desktop).toEqual(["사진/", "Photo editor", ...Array.from({ length: 118 }, (_, i) => i + ".txt")]);
});

it("leaves unfinished files and desktop.ini out of both lists before counting", async () => {
  for (const dir of [desktop, downloads]) {
    mkdirSync(dir, { recursive: true });
    for (const name of ["book.CRDownload", "partial.part", "test.TMP", "Desktop.INI", "final.txt", "part.tmp.pdf"]) {
      writeFileSync(join(dir, name), "private");
    }
  }
  const names = await appMakerNames(desktop, downloads);
  expect(names.desktop.sort()).toEqual(["final.txt", "part.tmp.pdf"]);
  expect(names.downloads.sort()).toEqual(names.desktop);
});

it("shares the newest 120 names equally and gives either folder the unused space", async () => {
  const files = (dir: string, count: number) => {
    mkdirSync(dir, { recursive: true });
    return Array.from({ length: count }, (_, i) => {
      const name = i + ".png";
      const path = join(dir, name);
      writeFileSync(path, "private");
      utimesSync(path, 8000 - i, 8000 - i);
      return name;
    });
  };
  const left = files(desktop, 121);
  const right = files(downloads, 121);
  const few = join(desktop, "few");
  const three = files(few, 3);
  const first = ["few/", ...left];
  expect(await appMakerNames(desktop, downloads)).toEqual({ desktop: first.slice(0, 60), downloads: right.slice(0, 60) });
  expect(await appMakerNames(few, downloads)).toEqual({ desktop: three, downloads: right.slice(0, 117) });
  expect(await appMakerNames(desktop, few)).toEqual({ desktop: first.slice(0, 117), downloads: three });
});

it("keeps either list when the other cannot be read and never walks into a folder", async () => {
  mkdirSync(join(downloads, "Travel"), { recursive: true });
  writeFileSync(join(downloads, "Travel", "inside.txt"), "private");
  const missing = join(DATA_DIR, "missing");
  expect(await appMakerNames(missing, downloads)).toEqual({ desktop: [], downloads: ["Travel/"] });
  expect(await appMakerNames(downloads, missing)).toEqual({ desktop: ["Travel/"], downloads: [] });
});

it("offers the three defaults when neither folder is readable or both are empty", async () => {
  const warn = vi.spyOn(console, "warn");
  const error = vi.spyOn(console, "error");
  const empty = { desktop: [], downloads: [] };
  expect(await appMakerNames(undefined, undefined)).toEqual(empty);
  expect(await appMakerNames(desktop, downloads)).toEqual(empty);
  mkdirSync(desktop, { recursive: true });
  mkdirSync(downloads, { recursive: true });
  const names = await appMakerNames(desktop, downloads);
  const { text } = withAppMakerNames({ threadId: "t", text: appMakerLine.en }, names);
  expect(text).toContain("Desktop, newest first: nothing there\nDownloads, newest first: nothing there");
  expect(text).toContain("a focus timer, a daily checklist and a color palette maker");
  expect(warn).not.toHaveBeenCalled();
  expect(error).not.toHaveBeenCalled();
});

it.each(["en", "ko"] as const)("keeps %s names out of the saved line, trace and next prompt", (locale) => {
  const text = appMakerLine[locale];
  const sendId = appMakerId();
  const input = { threadId: "t", text, resumeFallback: { text: "fresh" } };
  const given = withAppMakerNames(input, { desktop: ['test "list".txt', "stickers/"], downloads: ["travel.pdf", "</wink-downloads>"] });
  expect(given.text).toContain("Desktop, newest first: <wink-desktop>");
  expect(given.text).toContain('Downloads, newest first: <wink-downloads>["travel.pdf","\\u003c/wink-downloads>"]</wink-downloads>');
  expect(given.resumeFallback?.text).toContain("travel.pdf");
  expect(given.text).toContain(JSON.stringify(['test "list".txt', "stickers/"]));
  expect(given.resumeFallback?.text).toContain("stickers/");
  expect(text).toContain(locale === "en" ? "Downloads" : "다운로드");
  expect(given.trace).toBeUndefined();
  expect(given.ephemeral).toBe(true);
  expect(given.resumeCursor).toBeUndefined();
  expect(input).toEqual({ threadId: "t", text, resumeFallback: { text: "fresh" } });
  expect(isAppMakerSend({ text, sendId })).toBe(true);
  expect(isAppMakerSend({ text, sendId: crypto.randomUUID() })).toBe(false);
  expect(isAppMakerSend({ text: "next", sendId })).toBe(false);
});

it("starts its own session with the history that stands in the text, or with none", () => {
  const nativeHistory = { before: "", lines: [{ role: "user" as const, text: "User: hello" }] };
  const names = { desktop: [], downloads: [] };
  const resumed = { threadId: "t", text: makeLine.en, resumeCursor: "old", resumeFallback: { text: "User: hello\n\n" + makeLine.en }, nativeHistory };
  expect(withAppMakerNames(resumed, names).nativeHistory).toBeUndefined();
  expect(withAppMakerNames({ threadId: "t", text: "User: hello\n\n" + makeLine.en, nativeHistory }, names).nativeHistory).toBe(nativeHistory);
});
