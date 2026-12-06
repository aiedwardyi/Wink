import { mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

import { addToAboutYou } from "./about-you.ts";
import { DATA_DIR } from "./config.ts";
import { LOCAL_NOTES_MAX_FACTS, localNotes, localNotesFound, readLocalNotes, type NoteFiles } from "./local-memory.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";

let home: string;
const put = (path: string, text: string, seconds?: number) => {
  const file = join(home, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  if (seconds) utimesSync(file, seconds, seconds);
};
let opened: string[];
// the real reader, watched, so a test can tell which of the fixture's files were opened
const files = (): NoteFiles => ({ home, read: (path) => {
  opened.push(relative(home, path).replace(/\\/g, "/"));
  return readFileSync(path, "utf8");
} });
// what the card sends on Add to Memory: each tool's lines as one paste
const pasteOf = ({ source, facts }: { source: string; facts: string[] }) => `${facts.map((fact) => `- ${fact}`).join("\n")}\nSource: ${source}`;

beforeEach(() => {
  removeTestData(join(DATA_DIR, "about-you"));
  home = createFixtureHome("omb-local-notes-");
  put(".claude/projects/C--work-app/memory/MEMORY.md", "# Memory index\n- [Role](user_role.md) - data scientist who prefers Python\n", 1_000);
  put(".claude/projects/C--work-app/memory/user_role.md", [
    "---", "name: user role", "description: the user's job", "type: user", "---",
    "The user is a data scientist.", "", "```bash", "rm -rf build", "```", "- Prefers short answers.", "- My password is hunter2-very-secret", "",
  ].join("\n"), 3_000);
  put(".claude/projects/C--other/memory/api_token.md", "- The token is sk-live-123", 4_000);
  put(".claude/projects/C--other/memory/notes.txt", "- not a markdown note", 4_000);
  put(".claude/CLAUDE.md", "- Always use pnpm.");
  put(".claude/.credentials.json", "{}");
  put(".gemini/GEMINI.md", "- The user lives in Seoul.\n", 2_000);
  put(".gemini/oauth_creds.json", "{}");
  put(".codex/AGENTS.md", "- Codex rule.");
  put(".codex/AGENTS.override.md", "- Codex override.");
  put(".codex/auth.json", "{}");
  opened = [];
});

describe("notes already on this PC", () => {
  it("finds Claude Code auto memory and GEMINI.md, newest first, never what Wink already loads or a credential file", () => {
    expect(localNotes(home).map(({ source, path }) => [source, relative(home, path).replace(/\\/g, "/")])).toEqual([
      ["Claude Code", ".claude/projects/C--work-app/memory/user_role.md"],
      ["Gemini", ".gemini/GEMINI.md"],
      ["Claude Code", ".claude/projects/C--work-app/memory/MEMORY.md"],
    ]);
  });

  it("finds nothing in a home without them", () => {
    expect(localNotes(createFixtureHome("omb-local-notes-empty-"))).toEqual([]);
  });

  it("reads no file before the tap: finding them only lists and counts", () => {
    expect(localNotesFound(home)).toEqual({ sources: ["Claude Code", "Gemini"], notes: 3 });
    expect(opened).toEqual([]);
  });

  it("on the tap reads only the found notes, through the paste's password filter", () => {
    expect(readLocalNotes(files())).toEqual({
      groups: [
        { source: "Claude Code", facts: ["The user is a data scientist.", "Prefers short answers.", "Role - data scientist who prefers Python"] },
        { source: "Gemini", facts: ["The user lives in Seoul."] },
      ],
      found: 4,
      hidden: 1,
    });
    expect(opened.sort()).toEqual([".claude/projects/C--work-app/memory/MEMORY.md", ".claude/projects/C--work-app/memory/user_role.md", ".gemini/GEMINI.md"]);
  });

  it("saves like a paste, and a second tap brings nothing twice", () => {
    const first = readLocalNotes(files());
    for (const group of first.groups) expect(addToAboutYou(pasteOf(group), "2026-12-06")).toMatchObject({ source: group.source, added: group.facts.length, flagged: [] });
    expect(readFileSync(join(DATA_DIR, "about-you", "MEMORY.md"), "utf8")).not.toContain("hunter2");
    const second = readLocalNotes(files());
    expect(second).toEqual({ groups: [], found: 4, hidden: 1 });
    for (const group of first.groups) expect(addToAboutYou(pasteOf(group), "2026-12-07")).toMatchObject({ added: 0 });
  });

  it("brings at most the prompt's line budget, newest note first", () => {
    put(".claude/projects/C--big/memory/big.md", Array.from({ length: LOCAL_NOTES_MAX_FACTS + 50 }, (_, at) => `- Big fact number ${at}.`).join("\n"), 5_000);
    const { groups } = readLocalNotes(files());
    expect(groups.flatMap(({ facts }) => facts)).toHaveLength(LOCAL_NOTES_MAX_FACTS);
    expect(groups).toEqual([{ source: "Claude Code", facts: Array.from({ length: LOCAL_NOTES_MAX_FACTS }, (_, at) => `Big fact number ${at}.`) }]);
  });

  it("is served on Import Memory's routes", () => {
    const index = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
    expect(index).toContain('path === "/api/about-you/local" && method === "GET") return json(res, 200, localNotesFound())');
    expect(index).toContain('path === "/api/about-you/local" && method === "POST") return json(res, 200, readLocalNotes())');
  });
});
