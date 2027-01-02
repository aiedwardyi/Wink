import { existsSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { rememberNoted } from "./memory-noted.ts";
import { removeTestData } from "./testing/test-home.ts";
import { appendLines, ensureWorkspace, memoryFileRaw, memorySystemPrompt, readMemoryFile, saveMemoryFile, workspaceDir } from "./workspace.ts";

const bot = "atelier";
const opened = "# Memory\n- Uses pnpm (noted 2026-10-01)\n";
const tea = "- Likes green tea (noted 2026-10-14)", kayak = "- Owns a kayak (noted 2026-10-15)";
const path = () => join(ensureWorkspace(bot), "MEMORY.md");
const parked = () => readdirSync(join(workspaceDir(bot), "memory")).filter((name) => name.startsWith("MEMORY.conflict-"));
const told = () => memorySystemPrompt(bot).match(/MEMORY\.conflict-[0-9a-f]{8}\.md/g) ?? [];
const save = (...rows: string[]) => {
  for (const row of rows) {
    appendLines(path(), `${row}\n`);
    rememberNoted(workspaceDir(bot), [row]);
  }
};

afterEach(() => {
  if (existsSync(workspaceDir(bot))) removeTestData(workspaceDir(bot));
});

describe("a note Auto Notes said it saved", () => {
  it("is set aside once when another program saves the copy it opened before, and is not put back", () => {
    writeFileSync(path(), opened);
    save(tea, kayak);
    expect(told()).toEqual([]);
    const theirs = opened.replace("pnpm", "npm");
    writeFileSync(path(), theirs);
    const [copy] = told();
    expect(parked()).toEqual([copy]);
    expect(readFileSync(join(workspaceDir(bot), "memory", copy!), "utf8")).toContain(`\n${tea}\n${kayak}\n`);
    expect(memoryFileRaw(bot)).toBe(theirs);
    // the bot read it and removed the copy: nothing brings it up again
    unlinkSync(join(workspaceDir(bot), "memory", copy!));
    expect(told()).toEqual([]);
    expect(memoryFileRaw(bot)).toBe(theirs);
  });

  it("is gone for good when a line above a newer one is taken out, or a save that saw it leaves it out", () => {
    writeFileSync(path(), opened);
    save(tea, kayak);
    writeFileSync(path(), `${opened}${kayak}\n`);
    expect(told()).toEqual([]);
    const { text, revision } = readMemoryFile(bot);
    expect(saveMemoryFile(bot, text.replace(`${kayak}\n`, ""), revision).conflict).toBe(false);
    expect(told()).toEqual([]);
    expect(memoryFileRaw(bot)).toBe(opened);
  });

  it("waits while the file is missing or empty", () => {
    writeFileSync(path(), opened);
    save(tea);
    writeFileSync(path(), "");
    expect(told()).toEqual([]);
    writeFileSync(path(), `${opened}${tea}\n`);
    expect(told()).toEqual([]);
    expect(parked()).toEqual([]);
  });
});
