import * as fs from "node:fs";
import { linkSync, mkdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { addToAboutYou, declineImport, removeAboutYouSource } from "./about-you.ts";
import { DATA_DIR } from "./config.ts";
import { decodeNote, LOCAL_NOTES_MAX_FACTS, localNotes, localNotesFound, markLocalNotesSeen, readLocalNotes } from "./local-memory.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";

// passed through, so a test can watch which of the fixture's files get opened
vi.mock("node:fs", async (original) => ({ ...await original<typeof import("node:fs")>() }));
vi.mock("node:os", async (original) => ({ ...await original<typeof import("node:os")>() }));

let home: string;
const at = (path: string) => join(home, path);
const put = (path: string, text: string | Uint8Array, seconds?: number) => {
  const file = at(path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  if (seconds) utimesSync(file, seconds, seconds);
};
let opened: string[];
// what the routes run (GET lists, POST reads), on a PC whose home is the fixture
const onThisPc = <T>(run: () => T): T => {
  vi.spyOn(os, "homedir").mockReturnValueOnce(home);
  return run();
};
const tap = () => onThisPc(() => readLocalNotes());
// what the card sends on Add to Memory: each tool's lines as one paste
const pasteOf = ({ source, facts }: { source: string; facts: string[] }) => `${facts.map((fact) => `- ${fact}`).join("\n")}\nSource: ${source}`;
const savedFile = () => readFileSync(join(DATA_DIR, "about-you", "MEMORY.md"), "utf8");
const utf16 = (text: string, order: "le" | "be") => {
  const body = Buffer.from(text, "utf16le");
  return Buffer.concat([Buffer.from(order === "le" ? [0xff, 0xfe] : [0xfe, 0xff]), order === "le" ? body : body.swap16()]);
};

beforeEach(() => {
  removeTestData(join(DATA_DIR, "about-you"));
  home = createFixtureHome("omb-local-notes-");
  opened = [];
  for (const name of ["openSync", "readFileSync"] as const) {
    const real = fs[name] as (...args: unknown[]) => unknown;
    vi.spyOn(fs, name).mockImplementation(((path: unknown, ...rest: unknown[]) => {
      if (typeof path === "string" && path.startsWith(home + sep)) opened.push(relative(home, path).replace(/\\/g, "/"));
      return real(path, ...rest);
    }) as never);
  }
  put(".claude/projects/C--work-app/memory/MEMORY.md", "# Memory index\n- [Role](user_role.md) - data scientist who prefers Python\n", 1_000);
  put(".claude/projects/C--work-app/memory/user_role.md", [
    "---", "name: user role", "description: the user's job", "type: user", "---",
    "The user is a data scientist.", "", "```bash", "rm -rf build", "```", "- Prefers short answers.", "- My password is hunter2-very-secret", "",
  ].join("\n"), 3_000);
  put(".claude/projects/C--other/memory/api_token.md", "- The token is sk-live-123", 4_000);
  put(".claude/projects/C--other/memory/notes.txt", "- not a markdown note", 4_000);
  put(".claude/CLAUDE.md", "- Always use pnpm.");
  put(".claude/.credentials.json", JSON.stringify({ claudeAiOauth: { accessToken: "sk-ant-oat01-fixture", note: "- My password is hunter2zebra" } }));
  put(".gemini/GEMINI.md", "- The user lives in Seoul.\n", 2_000);
  put(".gemini/oauth_creds.json", "{}");
  put(".codex/AGENTS.md", "- Codex rule.");
  put(".codex/AGENTS.override.md", "- Codex override.");
  put(".codex/auth.json", "{}");
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("notes already on this PC", () => {
  it("finds Claude Code auto memory, newest first, never what the bots already load or a credential file", () => {
    expect(localNotes(home).map(({ source, path }) => [source, relative(home, path).replace(/\\/g, "/")])).toEqual([
      ["Claude Code", ".claude/projects/C--work-app/memory/user_role.md"],
      ["Claude Code", ".claude/projects/C--work-app/memory/MEMORY.md"],
    ]);
  });

  it("leaves out GEMINI.md, which Gemini bots load already, so the row names only Claude Code", () => {
    expect(onThisPc(() => localNotesFound())).toEqual({ sources: ["Claude Code"], notes: 2 });
    expect(tap().groups.map(({ source }) => source)).toEqual(["Claude Code"]);
    expect(opened).not.toContain(".gemini/GEMINI.md");
  });

  it("finds nothing in a home without them", () => {
    expect(localNotes(createFixtureHome("omb-local-notes-empty-"))).toEqual([]);
  });

  it("finding reads only the found notes, never a credential file", () => {
    expect(onThisPc(() => localNotesFound())).toEqual({ sources: ["Claude Code"], notes: 2 });
    expect(opened.sort()).toEqual([".claude/projects/C--work-app/memory/MEMORY.md", ".claude/projects/C--work-app/memory/user_role.md"]);
  });

  it("offers nothing when every fact of the notes is already in Import Memory", () => {
    for (const group of tap().groups) addToAboutYou(pasteOf(group), "2026-12-06");
    expect(onThisPc(() => localNotesFound())).toEqual({ sources: [], notes: 0 });
  });

  it("is not offered once the import offer was dismissed, even with new facts, and finding opens nothing", () => {
    const found = () => onThisPc(() => localNotesFound());
    expect(found()).toEqual({ sources: ["Claude Code"], notes: 2 });
    declineImport();
    opened = [];
    put(".claude/projects/C--new/memory/MEMORY.md", "- The user moved to Busan.", 9_000);
    expect(found()).toEqual({ sources: [], notes: 0 });
    expect(opened).toEqual([]);
  });

  it("keeps a note rewritten without a new fact imported, and offers it once an edit adds one", () => {
    const first = tap();
    for (const group of first.groups) addToAboutYou(pasteOf(group), "2026-12-06");
    markLocalNotesSeen(first.seen, home);
    const found = () => onThisPc(() => localNotesFound());
    put(".claude/projects/C--work-app/memory/user_role.md", "# About the user\n- Prefers short answers.\n\nThe user is a data scientist.\n", 9_000);
    expect(found()).toEqual({ sources: [], notes: 0 });
    put(".claude/projects/C--work-app/memory/user_role.md", "- Prefers short answers.\n- The user moved to Busan.\n", 10_000);
    expect(found()).toEqual({ sources: ["Claude Code"], notes: 1 });
  });

  it("on the tap reads only the found notes, through the paste's password filter", () => {
    expect(tap()).toEqual({
      groups: [{ source: "Claude Code", facts: ["The user is a data scientist.", "Prefers short answers.", "Role - data scientist who prefers Python"] }],
      found: 3,
      hidden: 1,
      left: 0,
      seen: localNotes(home).map(({ stamp }) => stamp),
    });
    expect(opened.sort()).toEqual([".claude/projects/C--work-app/memory/MEMORY.md", ".claude/projects/C--work-app/memory/user_role.md"]);
  });

  it("decodes UTF-16 and UTF-8 BOM notes before the password filter, so a password in one is never shown or saved", () => {
    put(".claude/projects/C--win/memory/user_notes.md", utf16("- The user drinks green tea.\r\n- My password is hunter2zebra\r\n", "le"), 5_000);
    put(".claude/projects/C--win/memory/user_games.md", utf16("- The user plays chess.\n- My password is hunter3zebra\n", "be"), 5_000);
    put(".claude/projects/C--win/memory/user_bike.md", Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("---\nname: bike\n---\n- The user bikes to work.\n")]), 5_000);
    const first = tap();
    const facts = first.groups.flatMap(({ facts }) => facts);
    expect(facts).toEqual(expect.arrayContaining(["The user drinks green tea.", "The user plays chess.", "The user bikes to work."]));
    expect(facts.join("\n")).not.toMatch(/hunter|password|\0|name: bike/i);
    expect(first.hidden).toBe(3);
    for (const group of first.groups) addToAboutYou(pasteOf(group), "2026-12-06");
    expect(savedFile()).toContain("The user drinks green tea.");
    expect(savedFile()).not.toMatch(/hunter|\0/);
  });

  it("skips a note in any other encoding, or not text at all, instead of reading it as garbage", () => {
    put(".claude/projects/C--win/memory/no_bom.md", Buffer.from("- My password is hunter2zebra\n", "utf16le"), 5_000);
    put(".claude/projects/C--win/memory/latin1.md", Buffer.from("- The user likes caf\xe9 au lait.\n", "latin1"), 5_000);
    put(".claude/projects/C--win/memory/binary.md", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x2d, 0x20, 0x41]), 5_000);
    const facts = tap().groups.flatMap(({ facts }) => facts);
    expect(facts).toEqual(["The user is a data scientist.", "Prefers short answers.", "Role - data scientist who prefers Python"]);
    expect(decodeNote(Buffer.from("- a fact\n"))).toBe("- a fact\n");
    expect(decodeNote(Buffer.from([0xfe, 0xff, 0x00]))).toBeNull();
  });

  it("never opens a second name for another file, a credential file included, nor a note behind a junction", () => {
    const memory = ".claude/projects/C--work-app/memory";
    linkSync(at(".claude/.credentials.json"), at(`${memory}/session_notes.md`));
    put(".claude/projects/C--twin/memory/a.md", "- The user has a twin.", 5_000);
    linkSync(at(".claude/projects/C--twin/memory/a.md"), at(".claude/projects/C--twin/memory/b.md"));
    put("elsewhere/memory/vault.md", "- From outside the Claude folder.", 5_000);
    put("elsewhere/project/memory/vault2.md", "- Also from outside.", 5_000);
    mkdirSync(at(".claude/projects/C--linked"));
    symlinkSync(at("elsewhere/memory"), at(".claude/projects/C--linked/memory"), "junction");
    symlinkSync(at("elsewhere/project"), at(".claude/projects/C--linked-project"), "junction");
    expect(localNotes(home).map(({ path }) => relative(home, path).replace(/\\/g, "/"))).toEqual([`${memory}/user_role.md`, `${memory}/MEMORY.md`]);
    const read = tap();
    expect(opened.sort()).toEqual([`${memory}/MEMORY.md`, `${memory}/user_role.md`]);
    expect(JSON.stringify(read)).not.toMatch(/twin|outside|sk-ant/);
    expect(read.hidden).toBe(1);
  });

  it("saves like a paste, and a second tap brings nothing twice", () => {
    const first = tap();
    for (const group of first.groups) expect(addToAboutYou(pasteOf(group), "2026-12-06")).toMatchObject({ source: group.source, added: group.facts.length, flagged: [] });
    expect(savedFile()).not.toContain("hunter2");
    expect(tap()).toMatchObject({ groups: [], found: 3, hidden: 1, left: 0 });
    for (const group of first.groups) expect(addToAboutYou(pasteOf(group), "2026-12-07")).toMatchObject({ added: 0 });
  });

  it("brings at most the prompt's line budget, newest note first, and a second tap adds nothing past it", () => {
    put(".claude/projects/C--big/memory/big.md", Array.from({ length: LOCAL_NOTES_MAX_FACTS + 50 }, (_, at) => `- Big fact number ${at}.`).join("\n"), 5_000);
    const first = tap();
    expect(first.groups).toEqual([{ source: "Claude Code", facts: Array.from({ length: LOCAL_NOTES_MAX_FACTS }, (_, at) => `Big fact number ${at}.`) }]);
    for (const group of first.groups) addToAboutYou(pasteOf(group), "2026-12-06");
    for (const date of ["2026-12-07", "2026-12-08"]) {
      const again = tap();
      expect(again).toMatchObject({ groups: [], left: 53 });
      for (const group of again.groups) addToAboutYou(pasteOf(group), date);
    }
    expect(savedFile().trim().split("\n")).toHaveLength(LOCAL_NOTES_MAX_FACTS);
    // what is left is said, at review and on each later tap
    expect(first.left).toBe(53);
  });

  it("is not offered again once imported, until a note is added or changed, and finding opens only those", () => {
    const first = tap();
    for (const group of first.groups) addToAboutYou(pasteOf(group), "2026-12-06");
    expect(markLocalNotesSeen(first.seen, home)).toEqual({ sources: [], notes: 0 });
    opened = [];
    const found = () => onThisPc(() => localNotesFound());
    expect(found()).toEqual({ sources: [], notes: 0 });
    put(".claude/projects/C--work-app/memory/user_role.md", "- The user moved to Busan.", 9_000);
    expect(found()).toEqual({ sources: ["Claude Code"], notes: 1 });
    put(".claude/projects/C--new/memory/MEMORY.md", "- A new project.", 9_000);
    expect(found()).toEqual({ sources: ["Claude Code"], notes: 2 });
    expect([...new Set(opened)].sort()).toEqual([".claude/projects/C--new/memory/MEMORY.md", ".claude/projects/C--work-app/memory/user_role.md"]);
  });

  it("counts a note changed after the tap as new, and a tap with nothing new as imported", () => {
    const first = tap();
    put(".claude/projects/C--work-app/memory/MEMORY.md", "- Changed after the tap.", 9_000);
    expect(markLocalNotesSeen(first.seen, home)).toEqual({ sources: ["Claude Code"], notes: 1 });
    for (const group of tap().groups) addToAboutYou(pasteOf(group), "2026-12-06");
    expect(tap().groups).toEqual([]);
    expect(onThisPc(() => localNotesFound())).toEqual({ sources: [], notes: 0 });
  });

  it("offers the notes again once their source is removed from Import Memory", () => {
    const first = tap();
    for (const group of first.groups) addToAboutYou(pasteOf(group), "2026-12-06");
    markLocalNotesSeen(first.seen, home);
    removeAboutYouSource("Claude Code");
    expect(onThisPc(() => localNotesFound())).toEqual({ sources: ["Claude Code"], notes: 2 });
  });

  it("is not offered while its saved lines fill what it may bring, even after a note changes, until they are removed", () => {
    put(".claude/projects/C--big/memory/big.md", Array.from({ length: LOCAL_NOTES_MAX_FACTS + 50 }, (_, at) => `- Big fact number ${at}.`).join("\n"), 5_000);
    const first = tap();
    for (const group of first.groups) addToAboutYou(pasteOf(group), "2026-12-06");
    markLocalNotesSeen(first.seen, home);
    opened = [];
    const found = () => onThisPc(() => localNotesFound());
    put(".claude/projects/C--work-app/memory/user_role.md", "- The user moved to Busan.", 9_000);
    expect(found()).toEqual({ sources: [], notes: 0 });
    expect(opened).toEqual([]);
    removeAboutYouSource("Claude Code");
    expect(found()).toEqual({ sources: ["Claude Code"], notes: 3 });
  });

  it("is served on Import Memory's routes", () => {
    const index = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
    expect(index).toContain('path === "/api/about-you/local" && method === "GET") return json(res, 200, localNotesFound())');
    expect(index).toContain('path === "/api/about-you/local" && method === "POST") return json(res, 200, readLocalNotes())');
    expect(index).toContain('return sent.success ? json(res, 200, markLocalNotesSeen(sent.data.seen))');
  });
});
