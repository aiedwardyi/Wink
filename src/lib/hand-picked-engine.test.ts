// Jennova alone on a PC, its server a stand-in on a free port: Wink itself must never choose it.
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";

import { AccountService } from "../../server/accounts.ts";
import { resolveAutomaticSelection, type AutomaticCandidate } from "../../server/automatic-selection.ts";
import { BotAccounts } from "../../server/bot-accounts.ts";
import { DATA_DIR } from "../../server/config.ts";
import { isEffortLevel, type InstanceConfigMap, type ModelSelection, type ProviderInstance } from "../../server/contracts.ts";
import { GlimmerDriver } from "../../server/drivers/glimmer.ts";
import { ProviderRegistry } from "../../server/harness/registry.ts";
import { chooseHandoff, subscriptionLogin } from "../../server/limit-handoff.ts";
import type { LimitWait } from "../../server/limit-wait-store.ts";
import { noteGenerator } from "../../server/memory-pass.ts";
import { translationGenerator, translationInstances } from "../../server/rooms/translate.ts";
import type { BotRecord, Store } from "../../server/store.ts";
import { makeFakeDriver } from "../../server/testing/fake-driver.ts";
import { evalSlice, sliceBetween } from "../../server/testing/source-slice.ts";
import { defaultModelEffort, isEffortOffered } from "../../shared/model-effort.ts";
import { isHandPickedEngineKind, isRetiredEngineKind } from "../../shared/model-selection.ts";
import { currentModel } from "../../shared/replaced-models.ts";
import { engineReady } from "../components/EngineSetup";
import { pickerRows } from "./cross-model-picker";
import { defaultModelSelection } from "./default-engine";
import { starterConnectEngines, supportedForSetup } from "./engine-rail";
import { suggestEngine } from "./group-wizard";
import type { InstanceInfo } from "../state/store";

const root = fileURLToPath(new URL("../..", import.meta.url));
const read = (file: string) => readFileSync(join(root, file), "utf8").replaceAll("\r\n", "\n");
const cut = <T,>(file: string, slices: Array<[from: string, to: string]>, name: string, deps: Parameters<typeof evalSlice>[0]) =>
  evalSlice<T>(deps, `${ts.transpile(slices.map(([from, to]) => sliceBetween(read(file), from, to, file)).join("\n"), { target: ts.ScriptTarget.ES2022 })}\nreturn ${name};`, "cut()");

const servers: Server[] = [];
const registries: ProviderRegistry[] = [];
afterEach(async () => {
  await Promise.all(registries.splice(0).map((registry) => registry.disposeAll()));
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
});

async function pc(id: "claude" | "glimmer") {
  const server = createServer((request, response) => {
    response.writeHead(request.url === "/props" ? 404 : 200, { "content-type": "application/json" });
    response.end(JSON.stringify({ data: [{ id: "muse-15" }] }));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  // SAFETY: a listening TCP server's address is an AddressInfo.
  const { port } = server.address() as AddressInfo;
  const bases: InstanceConfigMap = id === "claude" ? { claude: { driver: "claudeAgent" } } : { glimmer: {
    driver: "glimmerAgent", config: { cli: join(root, "server/testing/fake-claude-cli.ts") },
    environment: { GLIMMER_BASE_URL: `http://127.0.0.1:${port}/v1`, OPENMAUSBOT_PROBE_LOCAL_INJECT: "1" },
  } };
  const claude = makeFakeDriver({ kind: "claudeAgent" }).driver;
  const create = claude.create;
  claude.create = async (input) => ({ ...await create(input), generateText: async () => "", snapshot: async () => ({ state: "available", authenticated: true, accountIdentity: "mina" }) });
  const registry = new ProviderRegistry([claude, GlimmerDriver]);
  registries.push(registry);
  await registry.load(bases);
  await registry.get(id)!.modelsReady;
  // No list waits for Jennova's own server: her row stands once her check has landed.
  const checked = new Promise<void>((resolve) => { registry.onProbed(() => resolve()); });
  await registry.describe({ refresh: true });
  await checked;
  const rows = await registry.describeCached();
  const dir = join(DATA_DIR, `hand-picked-${id}`);
  mkdirSync(dir, { recursive: true });
  const accounts = new AccountService(dir, () => bases);
  // SAFETY: no choice in this file reads the store.
  const bots = new BotAccounts(accounts, registry, {} as Store, { captured: () => null });
  return { id, bases, registry, accounts, bots, rows, instances: bots.pickerInstances(bots.accountInstances(rows)) };
}

/** What Wink itself chooses on a PC with this one AI. */
async function chosen(id: "claude" | "glimmer") {
  const { bases, registry, accounts, bots, rows, instances } = await pc(id);
  expect(rows.map((row) => [row.instanceId, row.snapshot.state])).toEqual([[id, "available"]]);
  const candidate = ({ instanceId, driverKind, models, adapter }: ProviderInstance): AutomaticCandidate => ({
    instanceId, driverKind, defaultModel: models.default, available: true, authenticated: true, access: registry.engineAccess(driverKind), capabilities: {}, effortLevels: adapter.capabilities.effortLevels,
  });
  const selection: ModelSelection = { instanceId: "codex", model: "gpt-6.2-sol" };
  const login = { id, base: id, mainId: id, engine: "claude" as const, generation: 0, identity: "mina", loginKey: "mina" };
  // SAFETY: on the main login the hand-off reads only the wait's selection.
  const [wait, bot] = [{ selection } as LimitWait, {} as BotRecord];
  const dreams = bots.dreamJudges();
  return {
    "Auto and a new bot": Boolean(resolveAutomaticSelection({ candidates: registry.instances().map(candidate), requireAccess: true })),
    "a new bot in the app": Boolean(defaultModelSelection(instances)),
    "the group wizard": Boolean(suggestEngine(instances, ["codex"])),
    "setup, an AI is ready": cut<boolean>("src/components/Onboarding.tsx", [["const hasReadyEngine =", "  useEffect("]], "hasReadyEngine", {
      instances, claudeInstall: { check: (row: InstanceInfo) => row }, supportedForSetup, isRetiredEngineKind, isHandPickedEngineKind, engineReady,
    }),
    "setup, the first AIs": starterConnectEngines(instances).length > 0,
    "the next login at a limit, bots and workers": Boolean(subscriptionLogin(id, bases[id]!, registry, accounts, () => false)),
    "the next AI at a limit": Boolean(chooseHandoff(wait, [login], bot, {
      accounts, botAccounts: bots, registry, automaticRequirements: () => [], candidate, control: () => "bot", activate: () => {},
    })),
    "translation": Boolean(translationGenerator(undefined, translationInstances(registry, bots))),
    "Auto Notes": Boolean(noteGenerator(registry.instances())),
    "dreaming": [dreams.claude, dreams.gemini].some((judge) => judge instanceof Function),
    "a seat and a vote in a group's question": cut<(bot: Pick<BotRecord, "modelSelection">) => boolean>("server/index.ts", [["const sitsInCouncil =", "/** What a restart left owing"]], "sitsInCouncil", { isHandPickedEngineKind, registry })({ modelSelection: { instanceId: id, model: "" } }),
  };
}

it("never chooses Jennova by itself, where it would choose Claude", async () => {
  const claude = await chosen("claude");
  expect(claude).toEqual(Object.fromEntries(Object.keys(claude).map((place) => [place, true])));
  expect(await chosen("glimmer"), "Jennova runs only where a person picks it: this choice must ask isHandPickedEngineKind (shared/model-selection.ts)")
    .toEqual(Object.fromEntries(Object.keys(claude).map((place) => [place, false])));
}, 30_000);

it("knows every place that looks through all AIs", () => {
  const places: Record<string, number> = {};
  const files = ["server", "src", "shared"].flatMap((dir) => readdirSync(join(root, dir), { recursive: true, encoding: "utf8" })
    .map((name) => `${dir}/${name.replaceAll("\\", "/")}`).filter((name) => /\.tsx?$/.test(name) && !/\.test\.tsx?$|\/testing\//.test(name)));
  for (const file of files) {
    const text = read(file);
    for (const call of text.matchAll(/nstances(?:\([^()]*\))?\)?\??\.(?:find|findLast|filter|flatMap|sort|toSorted)(?=\()/g)) {
      let end = call.index + call[0].length;
      for (let depth = 0; end < text.length; end++) if (text[end] === "(") depth++; else if (text[end] === ")" && !--depth) break;
      // asks for one AI by its id or kind, or asks the mark
      if (!/(?:nstanceId|accountOf|\.id|\bid|driverKind) === |isHandPickedEngineKind/.test(text.slice(call.index, end))) places[file] = (places[file] ?? 0) + 1;
    }
  }
  expect(places, "New code looks through all AIs. If Wink itself chooses one there, ask isHandPickedEngineKind (shared/model-selection.ts) and add the choice to the test above; if not, count it here").toEqual({
    "server/index.ts": 1,
    "server/rooms/translate.ts": 2,
    "src/components/ChatNotice.tsx": 1,
    "src/components/CreateBotSheet.tsx": 1,
    "src/lib/ai-updates.ts": 1,
    "src/lib/custom-models.ts": 1,
    "src/lib/engine-rail.ts": 1,
    "src/lib/usage-auto-refresh.ts": 1,
    "src/lib/use-claude-install.ts": 1,
    "src/lib/use-engine-install.ts": 2,
  });
});

it("runs Jennova where a person picks it, in the picker or by name", async () => {
  const { registry, accounts, bots, instances } = await pc("glimmer");
  const current = { instanceId: "", model: "" };
  expect(pickerRows(instances, current).map(({ instance, cells }) => [instance.instanceId, cells.flatMap(({ options }) => options.map(({ id }) => id))])).toEqual([["glimmer", ["glimmer-1.5"]]]);
  const { checkedModelSelection, createdBotSelection } = cut<Record<"checkedModelSelection" | "createdBotSelection", (...input: unknown[]) => { ok: boolean }>>("server/index.ts", [
    ["const modelSelectionModeSchema =", "function checkedGroupResponder("], ["function instanceOffersModel(", "// Sync only:"],
  ], "{ checkedModelSelection, createdBotSelection }", { z, isEffortLevel, botAccounts: bots, registry, accounts, currentModel, isEffortOffered, defaultModelEffort });
  const picked = { instanceId: "glimmer", model: "glimmer-1.5" };
  expect(checkedModelSelection({ ...picked, effort: "low" })).toEqual({ ok: true, selection: { ...picked, effort: "low" } });
  expect(createdBotSelection({ instanceId: "claude", model: "claude-opus-5-6" }, "glimmer-1.5", undefined)).toMatchObject({ ok: true, selection: { ...picked, mode: "pinned" } });
}, 30_000);
