import * as fs from "node:fs";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR, instanceConfigs } from "./config.ts";
import type { InstanceConfigMap } from "./contracts.ts";
import * as atomic from "./atomic.ts";
import { ProviderRegistry } from "./harness/registry.ts";
import { ProviderReload } from "./harness/provider-reload.ts";
import { EventBus } from "./harness/bus.ts";
import { makeFakeDriver } from "./testing/fake-driver.ts";

vi.mock("node:fs", async (original) => ({ ...await original<typeof import("node:fs")>() }));

const core = await import("./accounts.ts").catch(() => null);
const bases: InstanceConfigMap = { claude: { driver: "claudeAgent" }, codex: { driver: "codex" }, grok: { driver: "grokAgent" } };
let next = 0;
function fixture() {
  expect(core, "account service exists").not.toBeNull();
  const dir = join(DATA_DIR, `accounts-test-${++next}`);
  mkdirSync(dir, { recursive: true });
  return { dir, service: new core!.AccountService(dir, () => bases) };
}

afterEach(() => vi.restoreAllMocks());

describe("PC-local accounts", () => {
  it("creates a saved account home only through add and openHome", () => {
    const repo = fileURLToPath(new URL("..", import.meta.url));
    const offenders: string[] = [];
    for (const dir of ["server", "electron"]) for (const file of readdirSync(join(repo, dir), { recursive: true, encoding: "utf8" })) {
      if (!/\.(?:ts|mjs|cjs)$/.test(file) || /[.-]test\.\w+$|\.d\.ts$/.test(file) || /^(?:testing|vendor|node_modules)[\\/]/.test(file)) continue;
      const name = `${dir}/${file.replace(/\\/g, "/")}`;
      const source = ts.createSourceFile(file, readFileSync(join(repo, dir, file), "utf8"), ts.ScriptTarget.Latest, true);
      const visit = (node: ts.Node, owner: string): void => {
        if ((ts.isMethodDeclaration(node) || ts.isFunctionDeclaration(node)) && node.name) owner = node.name.getText(source);
        if (ts.isCallExpression(node)) {
          const call = node.expression.getText(source).replace(/^(?:fs\.promises\.|fs\.|promises\.|this\.)/, "");
          const args = node.arguments.map((arg) => arg.getText(source));
          const at = `${name}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1} ${node.getText(source)}`;
          if (name === "server/accounts.ts") {
            if (call === "plainDirectory" && args[1] !== "false" && owner !== "add" && owner !== "openHome") offenders.push(at);
            if (call === "mkdirSync" && owner !== "plainDirectory" && args[0] !== "this.dataDir") offenders.push(at);
          // OpenAI credit keeps its own folder beside the data, not a saved account home.
          } else if (/^mkdir(?:Sync)?$/.test(call) && /\bhome\b|CODEX_HOME|CLAUDE_CONFIG_DIR|GROK_HOME/i.test(args.join()) && !(name === "server/worker-launch.ts" && args[0] === 'join(account.home, "state")')) offenders.push(at);
        }
        ts.forEachChild(node, (child) => visit(child, owner));
      };
      visit(source, "");
    }
    expect(offenders, "Only AccountService.openHome (Sign In) creates a missing saved account home; add() births new ones. Everything else reads a missing home as signed out").toEqual([]);
  });

  it("a provider reload runs no account check in a saved home that is missing", async () => {
    const { service } = fixture();
    const saved = await service.add("claude");
    rmSync(saved.home, { recursive: true });
    const fake = makeFakeDriver({ kind: "claudeAgent" }).driver;
    const checked: string[] = [];
    // As a first-run Claude CLI does: its account check sets up the config folder it is pointed at.
    const driver = { ...fake, create: async (input: Parameters<typeof fake.create>[0]) => {
      if (input.account && !input.deferAccountAuth) { checked.push(input.account.home); mkdirSync(input.account.home, { recursive: true }); }
      return fake.create(input);
    } };
    const registry = new ProviderRegistry([driver]);
    try {
      const configs = () => instanceConfigs({ instances: bases }, service.snapshot);
      await registry.load(configs(), { deferAccountAuth: true });
      const providers = new ProviderReload(registry, new EventBus(() => {}), configs());
      await service.stop(saved.id);
      await providers.reload(configs());
      expect(checked).toEqual([]);
      expect(existsSync(saved.home)).toBe(false);
    } finally { await registry.disposeAll(); }
  });

  it("keeps saved accounts whose home is gone and creates nothing at startup", async () => {
    const { dir, service } = fixture();
    const saved = [await service.add("claude"), await service.add("codex"), await service.add("grok")];
    writeFileSync(join(saved[0].home, "keep.json"), "keep");
    rmSync(saved[1].home, { recursive: true });
    rmSync(saved[2].home, { recursive: true });
    const mkdir = vi.spyOn(fs, "mkdirSync");
    const restored = new core!.AccountService(dir, () => bases);
    expect(restored.error).toBeUndefined();
    expect(restored.snapshot.map((row) => row.id)).toEqual(saved.map((row) => row.id));
    expect(saved.map((row) => core!.missingAccountHome(row))).toEqual([false, true, true]);
    expect([existsSync(saved[1].home), existsSync(saved[2].home)]).toEqual([false, false]);
    rmSync(dirname(saved[0].home), { recursive: true });
    expect(new core!.AccountService(dir, () => bases).snapshot).toHaveLength(3);
    expect(mkdir).not.toHaveBeenCalled();
  });

  it.each(["claude", "codex", "grok"])("openHome creates a missing saved %s home once and never touches what is inside", async (of) => {
    const { service } = fixture();
    const saved = await service.add(of);
    rmSync(dirname(saved.home), { recursive: true });
    service.openHome(saved.id);
    expect(readdirSync(saved.home)).toEqual(of === "codex" ? ["state"] : []);
    writeFileSync(join(saved.home, "auth.json"), "keep");
    const mkdir = vi.spyOn(fs, "mkdirSync");
    service.openHome(saved.id);
    expect(mkdir).not.toHaveBeenCalled();
    expect(readFileSync(join(saved.home, "auth.json"), "utf8")).toBe("keep");
  });

  it("openHome refuses an account that is gone", async () => {
    const { service } = fixture();
    const saved = await service.add("codex");
    await service.retire(saved.id);
    rmSync(saved.home, { recursive: true });
    expect(() => service.openHome(saved.id)).toThrow(expect.objectContaining({ status: 404 }));
    expect(existsSync(saved.home)).toBe(false);
  });

  it.each(["file", "home junction", "root junction", "missing drive"] as const)("openHome fails closed on a saved home that is a %s", async (kind) => {
    const { dir, service } = fixture();
    const saved = await service.add("codex");
    const target = join(dir, "target");
    rmSync(saved.home, { recursive: true });
    if (kind === "file") writeFileSync(saved.home, "keep");
    else if (kind === "home junction") {
      mkdirSync(target);
      symlinkSync(target, saved.home, "junction");
    } else if (kind === "root junction") {
      fs.renameSync(dirname(saved.home), target);
      symlinkSync(target, dirname(saved.home), "junction");
    } else {
      rmSync(dirname(saved.home), { recursive: true });
      const mkdir = fs.mkdirSync;
      vi.spyOn(fs, "mkdirSync").mockImplementation((path, options) => {
        if (String(path).startsWith(dirname(saved.home))) throw Object.assign(new Error("fixture missing drive"), { code: "ENOENT" });
        return mkdir(path, options);
      });
    }
    expect(() => service.openHome(saved.id)).toThrow();
    if (kind === "file") expect(readFileSync(saved.home, "utf8")).toBe("keep");
    else if (kind === "missing drive") expect(existsSync(dirname(saved.home))).toBe(false);
    else expect(readdirSync(target)).toEqual([]);
  });

  it.skipIf(process.platform !== "win32")("openHome fails closed when Windows denies creating inside a saved home", async () => {
    const { service } = fixture();
    const saved = await service.add("codex");
    rmSync(join(saved.home, "state"), { recursive: true });
    const who = execFileSync("whoami.exe", [], { encoding: "utf8", windowsHide: true }).trim();
    execFileSync("icacls.exe", [saved.home, "/deny", `${who}:(AD,WD)`], { windowsHide: true });
    try {
      expect(() => service.openHome(saved.id)).toThrow();
      expect(existsSync(join(saved.home, "state"))).toBe(false);
    } finally { execFileSync("icacls.exe", [saved.home, "/remove:d", who], { windowsHide: true }); }
  });

  it("accepts account directories below a linked ancestor", async () => {
    const { dir } = fixture();
    const target = join(dir, "target");
    mkdirSync(target);
    const alias = join(dir, "alias");
    symlinkSync(target, alias, process.platform === "win32" ? "junction" : "dir");
    const service = new core!.AccountService(join(alias, "data"), () => bases);
    await expect(service.add("claude")).resolves.toMatchObject({ of: "claude" });
  });

  it("keeps the fleet first and appends three accounts in add order", async () => {
    const { service } = fixture();
    const added = await Promise.all([service.add("claude"), service.add("codex"), service.add("claude")]);
    expect(added.map((row) => row.id)).toEqual(service.snapshot.map((row) => row.id));
    const map = instanceConfigs({}, service.snapshot);
    expect(Object.keys(map).slice(0, 6)).toEqual(Object.keys(instanceConfigs({})));
    expect(Object.keys(map).slice(6)).toEqual(added.map((row) => row.id));
    expect(Object.values(map).find((entry) => entry.driver === "claudeAgent")?.account).toBeUndefined();
    expect(service.list().filter((row) => row.of === "claude").map((row) => row.id)).toEqual(["claude", added[0].id, added[2].id]);
  });

  it("adds a ninth sign-in to one engine and keeps it after a restart", async () => {
    const { dir, service } = fixture();
    for (let i = 0; i < 8; i++) await service.add("claude");
    await expect(service.add("claude")).resolves.toMatchObject({ of: "claude" });
    expect(service.snapshot).toHaveLength(9);
    expect(new core!.AccountService(dir, () => bases).snapshot).toHaveLength(9);
  });

  it.each(["missing", "__proto__", "../claude", "constructor"])("refuses an unsupported base %s", async (of) => {
    await expect(fixture().service.add(of)).rejects.toThrow();
  });

  it("adds a second Grok sign-in in its own home and keeps the existing one as account 1", async () => {
    const { dir, service } = fixture();
    const added = await service.add("grok");
    expect(service.list().filter((row) => row.of === "grok").map((row) => [row.id, row.existing])).toEqual([["grok", true], [added.id, false]]);
    expect(added.home).toBe(join(dir, "accounts", added.id));
    expect(instanceConfigs({}, service.snapshot)[added.id]).toMatchObject({ driver: "grokAgent", account: { of: "grok", home: added.home } });
    expect(new core!.AccountService(dir, () => bases).snapshot).toEqual([added]);
  });

  it("serializes concurrent writes and restores the ordered snapshot once", async () => {
    const { dir, service } = fixture();
    await Promise.all(Array.from({ length: 6 }, () => service.add("claude")));
    const disk = JSON.parse(readFileSync(join(dir, "accounts.json"), "utf8"));
    expect(disk.version).toBe(1);
    expect(disk.accounts).toHaveLength(6);
    const restored = new core!.AccountService(dir, () => bases);
    writeFileSync(join(dir, "accounts.json"), "corrupt after startup");
    expect(restored.snapshot.map((row) => row.id)).toEqual(service.snapshot.map((row) => row.id));
    expect(instanceConfigs({}, restored.snapshot)).toHaveProperty(service.snapshot[0].id);
  });

  it("allocates an opaque fresh id and home after retirement", async () => {
    const { service } = fixture();
    const first = await service.add("claude");
    await service.retire(first.id);
    const next = await service.add("claude");
    expect(next.id).not.toBe(first.id);
    expect(next.home).not.toBe(first.home);
    expect(next.id).not.toContain("claude");
    expect(existsSync(first.home)).toBe(true);
    expect(service.snapshot).toEqual([next]);
  });

  it("advances only the changed identity's generation", async () => {
    const { service } = fixture();
    const first = await service.add("claude");
    const second = await service.add("claude");
    const signedIn = await service.identify(first.id, "engine-identity-a");
    expect(signedIn.generation).toBeGreaterThan(first.generation);
    expect((await service.identify(first.id, "engine-identity-a")).generation).toBe(signedIn.generation);
    expect((await service.identify(first.id, "engine-identity-b")).generation).toBeGreaterThan(signedIn.generation);
    expect(service.snapshot.find((row) => row.id === second.id)?.generation).toBe(second.generation);
    expect((await service.identify(first.id, undefined)).generation).toBeGreaterThan(signedIn.generation);
  });

  it.each(["{", '{"version":9,"accounts":[]}', '{"version":1,"accounts":[{"id":"../escape","of":"claude","generation":1,"state":"pending"}],"retired":[]}'])("fails closed on corrupt state %s", async (content) => {
    const { dir } = fixture();
    writeFileSync(join(dir, "accounts.json"), content);
    const restored = new core!.AccountService(dir, () => bases);
    expect(restored.snapshot).toEqual([]);
    expect(restored.list()).toEqual([expect.objectContaining({ state: "stopped", error: expect.stringContaining("accounts.json") })]);
    await expect(restored.add("claude")).rejects.toThrow(/accounts.json/);
    expect(readFileSync(join(dir, "accounts.json"), "utf8")).toBe(content);
  });

  it.each(["missing", "disabled"])("starts with accounts off when their base is %s", async (reason) => {
    const { dir, service } = fixture();
    await service.add("claude");
    const before = readFileSync(join(dir, "accounts.json"), "utf8");
    const restoredBases: InstanceConfigMap = reason === "missing" ? { codex: bases.codex } : { ...bases, claude: { ...bases.claude, enabled: false } };
    const restored = new core!.AccountService(dir, () => restoredBases);
    expect(restored.snapshot).toEqual([]);
    expect(restored.list()).toEqual([expect.objectContaining({ state: "stopped", error: expect.stringContaining("accounts.json") })]);
    await expect(restored.add("codex")).rejects.toThrow(/accounts.json/);
    expect(readFileSync(join(dir, "accounts.json"), "utf8")).toBe(before);
  });

  it("refuses an account-root alias", async () => {
    const { dir, service } = fixture();
    const target = join(dir, "alias-target");
    mkdirSync(target);
    symlinkSync(target, join(dir, "accounts"), process.platform === "win32" ? "junction" : "dir");
    await expect(service.add("claude")).rejects.toThrow(/link|alias/i);
  });

  it("rejects a duplicate id and an account used as a parent", async () => {
    const { dir, service } = fixture();
    const added = await service.add("claude");
    await expect(service.add(added.id)).rejects.toThrow();
    const file = join(dir, "accounts.json");
    const disk = JSON.parse(readFileSync(file, "utf8"));
    disk.accounts.push(disk.accounts[0]);
    writeFileSync(file, JSON.stringify(disk));
    expect(new core!.AccountService(dir, () => bases).list()).toEqual([expect.objectContaining({ state: "stopped", error: expect.stringContaining("accounts.json") })]);
  });

  it("keeps the old snapshot and file after an atomic write fails", async () => {
    const { dir, service } = fixture();
    const first = await service.add("claude");
    const before = readFileSync(join(dir, "accounts.json"), "utf8");
    vi.spyOn(atomic, "writeFileAtomic").mockImplementationOnce(() => { throw new Error("fixture write failed"); });
    await expect(service.add("codex")).rejects.toThrow("fixture write failed");
    expect(service.snapshot).toEqual([first]);
    expect(readFileSync(join(dir, "accounts.json"), "utf8")).toBe(before);
    await expect(service.add("codex")).resolves.toMatchObject({ of: "codex" });
  });

  it("refuses disabled bases and configured-id collisions", async () => {
    const { dir, service } = fixture();
    const added = await service.add("claude");
    expect(new core!.AccountService(dir, () => ({ ...bases, [added.id]: { driver: "codex" } })).list()).toEqual([expect.objectContaining({ state: "stopped", error: expect.stringContaining("accounts.json") })]);
    const other = join(dir, "disabled");
    const disabled = new core!.AccountService(other, () => ({ claude: { driver: "claudeAgent", enabled: false } }));
    await expect(disabled.add("claude")).rejects.toThrow("enabled Claude, Codex, Grok or Gemini");
  });
});
