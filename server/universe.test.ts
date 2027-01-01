import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { appMakerId, makeLine } from "../shared/app-maker.ts";
import { DATA_DIR } from "./config.ts";
import { startNote, startOrder } from "./start-lines.ts";
import type { Message } from "./store.ts";
import { removeTestData } from "./testing/test-home.ts";

const disk = vi.hoisted(() => ({ full: false, unread: "", locked: "" }));
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs, readFile: async (...args: Parameters<typeof fs.readFile>) => {
    if (disk.locked && String(args[0]).endsWith(disk.locked)) throw Object.assign(new Error("EBUSY: resource busy or locked, read"), { code: "EBUSY", syscall: "read" });
    return fs.readFile(...args);
  } };
});
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  const readFileSync = (...args: Parameters<typeof fs.readFileSync>) => {
    if (disk.locked && String(args[0]).endsWith(disk.locked)) throw Object.assign(new Error("EBUSY: resource busy or locked, read"), { code: "EBUSY", syscall: "read" });
    if (disk.unread && args[0] instanceof URL) throw Object.assign(new Error(disk.unread), { code: disk.unread, syscall: "read" });
    return fs.readFileSync(...args);
  };
  return { ...fs, readFileSync, writeFileSync: (...[path, data, options]: Parameters<typeof fs.writeFileSync>) => {
    fs.writeFileSync(path, disk.full ? String(data).slice(0, 5_000) : data, options);
    if (disk.full) throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC", syscall: "write" });
  } };
});

const folder = join(DATA_DIR, "workspaces", "nova");
beforeEach(() => void mkdirSync(folder, { recursive: true }));
afterEach(() => removeTestData(folder));

let count = 0;
const row = (over: Partial<Message>): Message => ({ id: `row-${++count}`, at: count, role: "user", kind: "text", parentId: null, ...over });
const card = (options: string[]) => row({ role: "bot", kind: "options", card: { title: "Your bot has a question", subtitle: "?", options, askUser: true } });
const answer = (to: Message, text: string) => row({ text, answersCard: to.id });
const labels = { en: "A universe", ko: "나만의 우주" };
const picks = (label: string = labels.en, locale: "en" | "ko" = "en") => {
  const ideas = card([label, "Checklist", "Colors"]);
  return [row({ text: makeLine[locale], sendId: appMakerId() }), ideas, answer(ideas, label)];
};
const turn = { threadId: "t", text: "said", resumeCursor: "old", resumeFallback: { text: "all of it" } };
const told = async (rows: Message[], into: string | undefined = folder) => {
  const given = (await startNote(startOrder(() => rows.toReversed(), rows.at(-1)!)!, undefined, undefined, into))(turn);
  expect(given.resumeCursor).toBe("old");
  return given.text;
};
const pages = () => readdirSync(folder).filter((name) => name.endsWith(".html")).sort();
const named = (rows: Message[]) => "universe-" + createHash("sha256").update(rows[2]!.id).digest("hex").slice(0, 8) + ".html";
const page = (name = pages()[0]!) => readFileSync(join(folder, name), "utf8");
const block = (html: string) => JSON.parse(/id="fill">([^<]*)</.exec(html)![1]!);

describe("the finished universe", () => {
  it("counts whole Korean syllables in the title and each star", async () => {
    await told(picks(labels.ko, "ko"));
    const html = page();
    const settings = html.slice(html.indexOf("var clamp ="), html.indexOf("var U = read()"));
    const wish = "가족들과 함께 제주도 여행 가기";
    const name = wish.normalize("NFD");
    const fill = JSON.stringify({ name, names: [name, { name: "민".repeat(29).normalize("NFD") }], lang: "ko" });
    const result = runInNewContext(settings + "\nread()", { $: (id: string) => ({ textContent: id === "fill" ? fill : "{}" }) });
    expect([result.name.normalize(), result.names[0].name.normalize()]).toEqual([wish, wish]);
    expect(result.names[1].name.normalize()).toBe("민".repeat(28));
  });

  it.each(["en", "ko"] as const)("lies in the bot's folder before the bot reads a word, with nothing about the person (%s)", async (locale) => {
    const rows = picks(labels[locale], locale);
    const text = await told(rows);
    expect(pages()).toEqual([named(rows)]);
    expect(block(page())).toEqual({ name: { en: "My universe", ko: "나만의 우주" }[locale], names: [], galaxy: "spiral", warmth: 0.5, dust: 0.6, crowd: 0.5, blackHoles: 0, seed: expect.any(Number), lang: locale });
    expect(page()).toContain(`<title>${labels[locale] === labels.ko ? labels.ko : "My universe"}</title>`);
    expect(text).toContain(join(folder, named(rows)));
    expect(text).toContain("Who should be a star in it?");
    expect(text).not.toContain("They asked for a small app");
  });

  it("says at its top how it is changed, inside the first 40 lines", async () => {
    await told(picks());
    const top = page().split("\n").slice(0, 40).join("\n");
    expect(top).toMatch(/first 40 lines/);
    expect(top).toMatch(/id="fill">[^<]*<\/script>/);
    expect(top.length).toBeLessThan(5_000);
    expect(page().split('"names": []')).toHaveLength(2);
    expect(page()).not.toMatch(/Mina|Grandma|Jeju/);
  });

  it("is laid once for one pick, also when its turn runs again or both screens answered", async () => {
    const rows = picks();
    await told(rows);
    await told(rows);
    await told([...rows, answer(rows[1]!, labels.en)]);
    expect(pages()).toEqual([named(rows)]);
  });

  it("keeps its page whatever happens to the others, and leaves every file that is there", async () => {
    writeFileSync(join(folder, "universe.html"), "their own page");
    const [first, second] = [picks(), picks()];
    await told(first);
    await told(second);
    const saved = page(named(second));
    expect(block(saved).seed).not.toBe(block(page(named(first))).seed);
    writeFileSync(join(folder, "universe-2.html"), saved);
    rmSync(join(folder, named(first)));
    const who = card([]);
    const text = await told([...second, who, answer(who, "Mira")]);
    expect(text).toContain(named(second));
    expect(text).toContain("put those names in");
    expect(pages()).toEqual([named(second), "universe-2.html", "universe.html"].sort());
    expect([page("universe.html"), page(named(second))]).toEqual(["their own page", saved]);
  });

  it("is laid anew, with the question once more, when their own page was deleted", async () => {
    const rows = picks();
    await told(rows);
    rmSync(join(folder, named(rows)));
    const who = card([]);
    expect(await told([...rows, who, answer(who, "Mira")])).toContain("Who should be a star in it?");
    expect(pages()).toEqual([named(rows)]);
  });

  it("takes the names they answer with into the same page, also after it was changed", async () => {
    const rows = picks();
    await told(rows);
    const path = join(folder, named(rows));
    const changed = page().replace('"names": []', '"names": ["Max"]');
    expect(changed).toContain('["Max"]');
    writeFileSync(path, changed);
    const who = card([]);
    const text = await told([...rows, who, answer(who, "me, my dog Max and grandma")]);
    expect(text).toContain(path);
    expect(text).toMatch(/first 40 lines/);
    expect(text).toContain("When they wish for a change of the page, with or without names, make that change");
    expect(text).not.toContain("Who should be a star");
    expect(page()).toBe(changed);
    expect(pages()).toEqual([named(rows)]);
  });

  it("links nothing when it cannot be laid down, and lies there once they try again", async () => {
    const rows = picks();
    const blocked = join(folder, "gone");
    writeFileSync(blocked, "");
    const failed = await told(rows, blocked);
    expect(failed).toMatch(/could not be saved/);
    expect(failed).not.toMatch(/\.html/);
    expect(pages()).toEqual([]);
    const again = card(["Try again"]);
    const text = await told([...rows, again, answer(again, "Try again")]);
    expect(text).toContain(join(folder, named(rows)));
    expect(text).toContain("Who should be a star in it?");
  });

  it("is built like any other idea by a bot without a folder, and only once", async () => {
    const rows = picks();
    const note = async (all: Message[]) => (await startNote(startOrder(() => all.toReversed(), all.at(-1)!)!, undefined, undefined, undefined))(turn).text;
    expect(await note(rows)).toContain("They asked for a small app");
    expect(await note(rows)).not.toMatch(/Try again|disk may be full/);
    const more = card([]);
    expect(await note([...rows, row({ role: "bot", text: "[Universe](universe.html)" }), more, answer(more, "Mira")])).toBe("said");
  });

  it("leaves no half page on a full disk, and no file of theirs is touched", async () => {
    writeFileSync(join(folder, "universe.html"), "their own page");
    const rows = picks();
    disk.full = true;
    try {
      expect(await told(rows)).toMatch(/could not be saved/);
    } finally {
      disk.full = false;
    }
    expect(pages()).toEqual(["universe.html"]);
    expect(page()).toBe("their own page");
    expect(await told(rows)).toContain(named(rows));
  });

  it.each(["our stars.html", "keep/universe.html", "universe.html"])("is still theirs under another name, in another folder and from an older Wink: %s", async (name) => {
    const rows = picks();
    await told(rows);
    mkdirSync(join(folder, "keep"));
    writeFileSync(join(folder, "album.html"), "<title>Album</title>");
    renameSync(join(folder, named(rows)), join(folder, name));
    const who = card([]);
    const text = await told([...rows, who, answer(who, "Jun")]);
    expect(text).toContain(join(folder, name));
    expect(text).toContain("put those names in");
    expect(text).not.toContain("Who should be a star");
    expect(existsSync(join(folder, named(rows)))).toBe(false);
  });

  it.each(["moved", "deleted"])("sends the bot to no other page at its old place: %s", async (fate) => {
    const rows = picks();
    await told(rows);
    const [path, other] = [join(folder, named(rows)), join(folder, "ours.html")];
    if (fate === "moved") renameSync(path, other);
    else rmSync(path);
    writeFileSync(path, "<title>Family album</title>");
    const who = card([]);
    const again = () => told([...rows, who, answer(who, "Jun")]);
    const text = await again();
    expect(text).not.toContain(path);
    expect(text).toContain(fate === "moved" ? other : "Who should be a star in it?");
    expect(await again()).toContain("put those names in");
    expect(pages()).toHaveLength(2);
    expect(readFileSync(path, "utf8")).toBe("<title>Family album</title>");
  });

  it("is the page changed last when they kept a copy", async () => {
    const rows = picks();
    await told(rows);
    for (const [name, day] of [["copy.html", 1], ["ours.html", 2], ["older.html", 0]] as const) {
      writeFileSync(join(folder, name), page(named(rows)));
      utimesSync(join(folder, name), day, day);
    }
    rmSync(join(folder, named(rows)));
    const who = card([]);
    expect(await told([...rows, who, answer(who, "Jun")])).toContain(join(folder, "ours.html"));
  });

  it.each([["older", 1], ["empty", 4_000_000_000]])("is the one they named, not an %s copy at its old place", async (_copy, day) => {
    const rows = picks();
    await told(rows);
    const [path, sky] = [join(folder, named(rows)), join(folder, "sky.html")];
    const first = page();
    writeFileSync(sky, first.replace('"names": []', '"names": ["Mina"]'));
    utimesSync(path, day, day);
    const who = card([]);
    const text = await told([...rows, who, answer(who, "Jin")]);
    expect(text).toContain(`<${sky}>`);
    expect(text).not.toContain(path);
    expect(page(named(rows))).toBe(first);
  });

  it("is found beside a page that does not open, and is not made twice when it can be that one", async () => {
    const rows = picks();
    await told(rows);
    const sky = join(folder, "sky.html");
    renameSync(join(folder, named(rows)), sky);
    writeFileSync(join(folder, "album.html"), "<title>Album</title>");
    const who = card([]);
    const again = () => told([...rows, who, answer(who, "Jin")]);
    try {
      disk.locked = "album.html";
      expect(await again()).toContain(`<${sky}>`);
      disk.locked = "sky.html";
      const text = await again();
      expect(text).toContain("could not be opened");
      expect(text).toContain("Try again");
      expect(text).not.toContain(".html");
    } finally {
      disk.locked = "";
    }
    expect(pages()).toEqual(["album.html", "sky.html"]);
    expect(await again()).toContain("put those names in");
  });

  it.each([[".archive", true], ["node_modules", false], [".git", false]])("is looked for in %s: %s", async (place, looked) => {
    const rows = picks();
    await told(rows);
    mkdirSync(join(folder, place));
    renameSync(join(folder, named(rows)), join(folder, place, "sky.html"));
    const who = card([]);
    expect((await told([...rows, who, answer(who, "Jin")])).includes(join(folder, place, "sky.html"))).toBe(looked);
    expect(pages()).toHaveLength(looked ? 0 : 1);
  });

  it("lets everything else go on while it is looked for among many pages", async () => {
    const rows = picks();
    await told(rows);
    renameSync(join(folder, named(rows)), join(folder, "sky.html"));
    for (let i = 0; i < 200; i++) writeFileSync(join(folder, `note-${i}.html`), "x".repeat(32_768));
    const who = card([]);
    let [ticks, looking] = [0, true];
    const tick = () => void (looking && (ticks++, setImmediate(tick)));
    setImmediate(tick);
    const text = await told([...rows, who, answer(who, "Jin")]);
    looking = false;
    expect(text).toContain("sky.html");
    expect(ticks).toBeGreaterThan(200);
  });

  it.each(["EIO", "EACCES", "EPERM", "ENOSPC"])("stays as they made it when Wink can read no template and write nothing: %s", async (code) => {
    const rows = picks();
    await told(rows);
    const saved = page().replace('"names": []', '"names": ["Mina"]');
    writeFileSync(join(folder, named(rows)), saved);
    const who = card([]);
    Object.assign(disk, { full: true, unread: code });
    try {
      expect(await told([...rows, who, answer(who, "Jun")])).toContain("put those names in");
    } finally {
      Object.assign(disk, { full: false, unread: "" });
    }
    expect(pages()).toEqual([named(rows)]);
    expect(page()).toBe(saved);
  });

  it.each(["A Universe map", "Universe", "a universe", "Un universo", "Focus timer"])("is not what they get for another label: %s", async (label) => {
    expect(await told(picks(label))).toContain("They asked for a small app");
    expect(pages()).toEqual([]);
  });
});

it("stands first among the ideas when nothing gives a clue, in English and Korean alone", async () => {
  const line = row({ text: makeLine.en, sendId: appMakerId() });
  for (const does of ["look", "ideas"] as const) {
    const { text } = (await startNote({ does, line }, undefined, undefined))(turn);
    expect(text).toContain('"A universe" (in Korean "나만의 우주"), a daily checklist and a color palette maker');
    expect(text).toContain("In a language other than English or Korean, no clear activity means a focus timer");
  }
});
