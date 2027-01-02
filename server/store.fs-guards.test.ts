import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ModelSelection } from "./contracts.ts";

const fsPlan = vi.hoisted(() => ({ linksHandedToRm: [] as string[], lockedRenames: [] as string[], vanished: [] as string[] }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const links = (path: string): string[] => {
    const stat = actual.lstatSync(path, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) return [path];
    return stat?.isDirectory() ? actual.readdirSync(path).flatMap((name) => links(join(path, name))) : [];
  };
  return {
    ...actual,
    // Electron's recursive rmSync empties a junction's target; vitest's Node does not, so the links it is handed are counted instead
    rmSync: (...args: Parameters<typeof actual.rmSync>) => {
      if (args[1]?.recursive) fsPlan.linksHandedToRm.push(...links(String(args[0])));
      return actual.rmSync(...args);
    },
    lstatSync: (...args: Parameters<typeof actual.lstatSync>) => {
      if (!fsPlan.vanished.includes(String(args[0]))) return actual.lstatSync(...args);
      if (args[1]?.throwIfNoEntry === false) return undefined;
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    },
    renameSync: (...args: Parameters<typeof actual.renameSync>) => {
      if (args.some((path) => fsPlan.lockedRenames.includes(String(path)))) throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
      return actual.renameSync(...args);
    },
  };
});

// The test setup already loads these modules, so re-import them with the mocked fs.
vi.resetModules();
const { DATA_DIR } = await import("./config.ts");
const { removeTestData } = await import("./testing/test-home.ts");
const { closeMessageDb } = await import("./message-db.ts");
const { Store, normalizeGroupDefaultResponder } = await import("./store.ts");
const { BotTrash, trashedWorkspaceDir } = await import("./bot-trash.ts");
const { RoutineManager } = await import("./routines.ts");
const { ensureWorkspace, workspaceDir, WORKSPACES_DIR } = await import("./workspace.ts");

const selection = (): ModelSelection => ({ instanceId: "claude", model: "claude-sonnet-5" });

describe("Store file guards", () => {
  let project: string;
  beforeEach(() => {
    removeTestData(DATA_DIR);
    project = mkdtempSync(join(tmpdir(), "omb-linked-project-"));
    mkdirSync(join(project, "src"));
    writeFileSync(join(project, "src", "main.ts"), "export const answer = 42;");
    fsPlan.linksHandedToRm = [];
    fsPlan.lockedRenames = [];
    fsPlan.vanished = [];
  });
  afterEach(() => {
    closeMessageDb();
    rmSync(project, { recursive: true, force: true });
  });

  it("deleting a bot unlinks every link in its folder and leaves the targets", () => {
    const store = new Store(selection);
    const bot = store.createBot({ name: "Coder" }, { seedMessages: false });
    const workspace = ensureWorkspace(bot.id);
    mkdirSync(join(workspace, "apps", "web"), { recursive: true });
    symlinkSync(project, join(workspace, "project"), "junction");
    symlinkSync(project, join(workspace, "apps", "web", "node_modules"), "junction");

    expect(store.deleteBot(bot.id)).toBe(true);

    expect(fsPlan.linksHandedToRm).toEqual([]);
    expect(existsSync(workspace)).toBe(false);
    expect(readFileSync(join(project, "src", "main.ts"), "utf8")).toBe("export const answer = 42;");
  });

  it("deleting a bot still clears its folder when a file vanishes mid-walk", () => {
    const store = new Store(selection);
    const bot = store.createBot({ name: "Coder" }, { seedMessages: false });
    const workspace = ensureWorkspace(bot.id);
    writeFileSync(join(workspace, "a-temp.txt"), "x");
    symlinkSync(project, join(workspace, "project"), "junction");
    fsPlan.vanished = [join(workspace, "a-temp.txt")];

    expect(store.deleteBot(bot.id)).toBe(true);

    expect(fsPlan.linksHandedToRm).toEqual([]);
    expect(existsSync(workspace)).toBe(false);
    expect(readdirSync(project)).toEqual(["src"]);
  });

  it("deleting a bot whose folder is itself a link removes only the link", () => {
    const store = new Store(selection);
    const bot = store.createBot({ name: "Coder" }, { seedMessages: false });
    mkdirSync(WORKSPACES_DIR, { recursive: true });
    symlinkSync(project, workspaceDir(bot.id), "junction");

    expect(store.deleteBot(bot.id)).toBe(true);

    expect(fsPlan.linksHandedToRm).toEqual([]);
    expect(lstatSync(workspaceDir(bot.id), { throwIfNoEntry: false })).toBeUndefined();
    expect(readdirSync(project)).toEqual(["src"]);
  });

  it("emptying the trash unlinks every link in a trashed folder and leaves the targets", () => {
    const store = new Store(selection);
    const routines = new RoutineManager({ file: join(DATA_DIR, "routines.json"), botState: () => "ready", createTask: () => null, startTurn: async () => {}, startChatTurn: async () => {} });
    const trash = new BotTrash(store, routines);
    const bot = store.createBot({ name: "Coder" }, { seedMessages: false });
    const workspace = ensureWorkspace(bot.id);
    mkdirSync(join(workspace, "apps", "web"), { recursive: true });
    symlinkSync(project, join(workspace, "project"), "junction");
    symlinkSync(project, join(workspace, "apps", "web", "node_modules"), "junction");
    trash.trash(bot.id);

    trash.empty([bot.id], { tellOthers: true });

    expect(fsPlan.linksHandedToRm).toEqual([]);
    expect(existsSync(trashedWorkspaceDir(bot.id))).toBe(false);
    expect(readFileSync(join(project, "src", "main.ts"), "utf8")).toBe("export const answer = 42;");
  });

  it("refuses to save over an unreadable bots.json it could not set aside", () => {
    mkdirSync(DATA_DIR, { recursive: true });
    const path = join(DATA_DIR, "bots.json");
    writeFileSync(path, '[{"id": "bot-1"');
    const store = new Store(selection);
    fsPlan.lockedRenames = [path];

    expect(() => store.createBot({ name: "First" }, { seedMessages: false })).toThrow("EBUSY");
    expect(readFileSync(path, "utf8")).toBe('[{"id": "bot-1"');

    fsPlan.lockedRenames = [];
    store.createBot({ name: "Second" }, { seedMessages: false });
    const kept = readdirSync(DATA_DIR).filter((name) => /^bots\.bad-\d+\.json$/.test(name));
    expect(kept.map((name) => readFileSync(join(DATA_DIR, name), "utf8"))).toEqual(['[{"id": "bot-1"']);
  });

  it("loads good groups and keeps a copy of damaged groups.json entries before writing", () => {
    const seed = new Store(selection);
    const bot = seed.createBot({ name: "Coder" }, { seedMessages: false });
    const first = seed.createGroup("Alpha", [bot.id]);
    const second = seed.createGroup("Beta", [bot.id]);
    const groupsPath = join(DATA_DIR, "groups.json");
    const saved = JSON.parse(readFileSync(groupsPath, "utf8"));
    const damaged = JSON.stringify([
      saved[0],
      null,
      { id: "bad-no-members", name: "NoMembers", threadId: "t-no-members", createdAt: 1 },
      { id: "bad-null-members", name: "NullMembers", threadId: "t-null-members", memberIds: null, defaultResponder: { kind: "member", botId: bot.id }, createdAt: 1 },
      { id: "bad-str-members", name: "StrMembers", threadId: "t-str-members", memberIds: bot.id, createdAt: 1 },
      { id: "bad-tasks", name: "BadTasks", threadId: "t-bad-tasks", memberIds: [bot.id], tasks: "not-a-list", createdAt: 1 },
      saved[1],
    ], null, 2);
    writeFileSync(groupsPath, damaged);

    const live = new Store(selection);
    expect(live.groups.map((g) => g.id)).toEqual([second.id, first.id]);
    expect(live.groups.map((g) => g.name)).toEqual(["Beta", "Alpha"]);
    const backups = readdirSync(DATA_DIR).filter((name) => /^groups\.bad-\d+\.json$/.test(name));
    expect(backups).toHaveLength(1);
    expect(readFileSync(join(DATA_DIR, backups[0]!), "utf8")).toBe(damaged);
    expect(JSON.parse(readFileSync(groupsPath, "utf8")).map((g: { id: string }) => g.id)).toEqual([second.id, first.id]);

    // A second start loads the cleaned file cleanly without making another backup copy.
    const next = new Store(selection);
    expect(next.groups.map((g) => g.id)).toEqual([second.id, first.id]);
    expect(readdirSync(DATA_DIR).filter((name) => /^groups\.bad-\d+\.json$/.test(name))).toHaveLength(1);
    expect(normalizeGroupDefaultResponder({ kind: "member", botId: bot.id }, null as unknown as string[])).toEqual({ kind: "mentions" });
  });

  it("refuses to overwrite damaged groups.json until its backup copy succeeds", () => {
    const seed = new Store(selection);
    const bot = seed.createBot({ name: "Coder" }, { seedMessages: false });
    const first = seed.createGroup("Alpha", [bot.id]);
    const groupsPath = join(DATA_DIR, "groups.json");
    const saved = JSON.parse(readFileSync(groupsPath, "utf8"));
    const damaged = JSON.stringify([saved[0], { id: "bad", name: "Bad", threadId: "t-bad", memberIds: null, defaultResponder: { kind: "member", botId: bot.id }, createdAt: 1 }]);
    writeFileSync(groupsPath, damaged);

    fsPlan.lockedRenames = [groupsPath];
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    const live = new Store(selection);
    warn.mockRestore();
    expect(live.groups.map((g) => g.id)).toEqual([first.id]);
    expect(readFileSync(groupsPath, "utf8")).toBe(damaged);

    fsPlan.lockedRenames = [];
    live.patchGroup(first.id, { pinned: true });
    const backups = readdirSync(DATA_DIR).filter((name) => /^groups\.bad-\d+\.json$/.test(name));
    expect(backups.map((name) => readFileSync(join(DATA_DIR, name), "utf8"))).toEqual([damaged]);
    expect(new Store(selection).group(first.id)?.pinned).toBe(true);
  });
});
