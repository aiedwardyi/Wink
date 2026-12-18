// Codex model catalog — official ChatGPT rows stay in the main picker;
// everything the user already wired in ~/.codex (providers, profiles,
// cached catalogs, live /v1/models) is tagged `custom` so ModelPicker
// can hide it behind Custom. `codex app-server` thread/start takes
// `model` + `modelProvider` separately; picker ids encode both.
import type { ChildProcess } from "node:child_process";
import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, sep } from "node:path";
import { parse } from "smol-toml";
import { z } from "zod";
import { CODEX_ASTRA, currentModel, replacedModelLabel, savedModel } from "../../shared/replaced-models.ts";
import { canonicalAccountHome, type AccountContext } from "../account-policy.ts";
import { CODEX_CREDIT_ID } from "../codex-credit.ts";
import { DATA_DIR } from "../config.ts";
import { parseCodexAccount, type CodexAccount } from "./codex-account.ts";
import { codexDirect } from "./codex-direct.ts";

import type { ModelCatalog } from "../contracts.ts";
import { isAllowedOrigin } from "../http-helpers.ts";
import { killCliTree, spawnCli } from "../procs.ts";
import { mergeLocalInject } from "./local-inject.ts";

export const STATIC_CODEX_MODELS: ModelCatalog = {
  default: "gpt-6.2-sol",
  options: [
    CODEX_ASTRA,
    { id: "gpt-6.2-sol", label: "GPT-6.2 Sol" },
    { id: "gpt-6.1-terra", label: "GPT-6.1 Terra" },
    { id: "gpt-6-luna", label: "GPT-6 Luna" },
  ],
};

/** Built-in ChatGPT / OpenAI provider id. Official picker rows force this
 *  so a user's local `model_provider = "omlx"` does not swallow GPT-5.6. */
export const OFFICIAL_CODEX_PROVIDER = "openai";

const SEP = "::";
const MODEL_ID = /^[\w][\w./:+-]*$/;
const PROVIDER_ID = /^[a-z][a-z0-9_-]*$/i;

export function encodeCodexSelection(provider: string, model: string): string {
  return `${provider}${SEP}${model}`;
}

export function decodeCodexSelection(id: string | null | undefined, resolveModel = currentModel): {
  model: string | null;
  modelProvider: string | null;
} {
  if (!id) return { model: null, modelProvider: null };
  const sep = id.indexOf(SEP);
  if (sep > 0) {
    const modelProvider = id.slice(0, sep);
    const model = id.slice(sep + SEP.length);
    return { model: modelProvider === OFFICIAL_CODEX_PROVIDER ? resolveModel("codex", model) : model, modelProvider };
  }
  // Every official app-server picker row has a bare id. Custom providers are
  // always provider-qualified above, so a newly released cloud model must not
  // silently fall through to the user's configured local provider.
  return { model: resolveModel("codex", id), modelProvider: MODEL_ID.test(id) ? OFFICIAL_CODEX_PROVIDER : null };
}

export function decodeSavedCodexSelection(id: string | null | undefined) {
  return decodeCodexSelection(id, savedModel);
}

// A new app-server started while a force-killed one still holds CODEX_HOME
// exits with "failed to initialize state runtime", so spawns wait these out.
const dyingAppServers = new Map<string, Set<Promise<void>>>();

export function retireAppServer(child: ChildProcess, home = codexHome(process.env)): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const key = canonicalAccountHome(home);
  let dying = dyingAppServers.get(key);
  if (!dying) dyingAppServers.set(key, dying = new Set());
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  dying.add(closed);
  void closed.then(() => { dying.delete(closed); if (!dying.size && dyingAppServers.get(key) === dying) dyingAppServers.delete(key); });
  killCliTree(child);
}

export async function awaitDyingAppServers(limitMs = 2_000, home = codexHome(process.env)): Promise<void> {
  const dying = dyingAppServers.get(canonicalAccountHome(home));
  if (!dying?.size) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.all(dying),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, limitMs);
    }),
  ]);
  clearTimeout(timer);
}

interface CodexAppServerModel {
  id?: unknown;
  displayName?: unknown;
  hidden?: unknown;
  isDefault?: unknown;
}

interface CodexCatalogPolicy {
  account?: AccountContext;
  baseHome?: string;
  onAccount?: (value: CodexAccount) => void;
  onCatalog?: (catalog: ModelCatalog | null, userAgent: string | undefined) => void;
}

/** Ask the installed Codex CLI for the ChatGPT model catalog it can actually
 * use. This is the authoritative subscription catalog and changes more often
 * than OpenMausBot releases, so consume every page instead of hard-coding the
 * current set forever. */
export function readCodexAppServerModelCatalog(
  cli: string,
  env: Record<string, string | undefined>,
  timeoutMs = 8_000,
  policy?: CodexCatalogPolicy,
): Promise<ModelCatalog | null> {
  return awaitDyingAppServers(2_000, policy?.account?.home ?? codexHome(env)).then(() => new Promise<ModelCatalog | null>((resolve) => {
    const child = spawnCli(cli, ["app-server"], {
      cwd: homedir(),
      env,
      direct: codexDirect,
      ...(policy?.account ? { account: policy.account, accountDriver: "codex" } : {}),
      stdio: ["pipe", "pipe", "pipe"],
    });
    let settled = false;
    let buffer = "";
    let nextId = 1;
    const models: CodexAppServerModel[] = [];
    const cursors = new Set<string>();
    const pending = new Map<number, "initialize" | "models" | "account">();
    let accountReady = !policy?.onAccount;
    let catalogReady: ModelCatalog | null = null;
    let userAgent: string | undefined;

    const finish = (catalog: ModelCatalog | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      policy?.onCatalog?.(catalog, userAgent);
      retireAppServer(child, policy?.account?.home ?? codexHome(env));
      void awaitDyingAppServers(2_000, policy?.account?.home ?? codexHome(env)).then(() => resolve(catalog));
    };
    const request = (method: string, params: unknown, kind: "initialize" | "models" | "account") => {
      const id = nextId++;
      pending.set(id, kind);
      try {
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      } catch {
        finish(null);
      }
    };
    const requestModels = (cursor: string | null) => {
      request("model/list", { cursor, limit: 100 }, "models");
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    timer.unref?.();

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (!line.trim()) continue;
        let message: any;
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        const kind = pending.get(message.id);
        if (!kind) continue;
        pending.delete(message.id);
        if (message.error) {
          if (kind === "account") {
            policy?.onAccount?.({});
            accountReady = true;
            if (catalogReady) finish(catalogReady);
            continue;
          }
          finish(null);
          return;
        }
        if (kind === "initialize") {
          userAgent = z.string().safeParse(message.result?.userAgent).data;
          try {
            child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "initialized", params: {} })}\n`);
          } catch {
            finish(null);
            return;
          }
          if (policy?.onAccount) request("account/read", { refreshToken: false }, "account");
          requestModels(null);
          continue;
        }

        if (kind === "account") {
          policy?.onAccount?.(parseCodexAccount(message.result));
          accountReady = true;
          if (catalogReady) finish(catalogReady);
          continue;
        }

        const page = message.result;
        if (Array.isArray(page?.data)) models.push(...page.data);
        const cursor = typeof page?.nextCursor === "string" && page.nextCursor ? page.nextCursor : null;
        if (cursor && !cursors.has(cursor)) {
          cursors.add(cursor);
          requestModels(cursor);
          continue;
        }

        const options: ModelCatalog["options"] = [];
        const seen = new Set<string>();
        let defaultModel: string | null = null;
        for (const row of models) {
          if (row.hidden === true || typeof row.id !== "string" || !MODEL_ID.test(row.id) || seen.has(row.id)) continue;
          seen.add(row.id);
          options.push({
            id: row.id,
            label: typeof row.displayName === "string" && row.displayName.trim() ? row.displayName : row.id,
          });
          if (row.isDefault === true) defaultModel = row.id;
        }
        if (!options.length) {
          finish(null);
          return;
        }
        catalogReady = {
          default: defaultModel && seen.has(defaultModel) ? defaultModel : options[0].id,
          options,
        };
        if (accountReady) finish(catalogReady);
      }
    });
    child.on("error", () => finish(null));
    child.on("close", () => finish(null));
    request("initialize", { clientInfo: { name: "openmausbot", version: "1" } }, "initialize");
  }));
}

export function codexHome(env: Record<string, string | undefined>): string {
  if (env.CODEX_HOME) return env.CODEX_HOME;
  return join(env.HOME || env.USERPROFILE || homedir(), ".codex");
}

interface CodexProvider {
  id: string;
  name?: string;
  baseUrl?: string;
  envKey?: string;
  requiresOpenAIAuth: boolean;
}

interface CodexToml {
  model?: string;
  modelProvider?: string;
  providers: CodexProvider[];
}

function tomlTable(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function tomlString(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

function parseCodexToml(text: string): CodexToml {
  let config;
  try {
    config = parse(text, { integersAsBigInt: "asNeeded" });
  } catch {
    return { providers: [] };
  }
  const providers = Object.entries(tomlTable(config.model_providers))
    .filter(([id]) => PROVIDER_ID.test(id))
    .map(([id, value]) => {
      const fields = tomlTable(value);
      return {
        id, name: tomlString(fields.name), baseUrl: tomlString(fields.base_url), envKey: tomlString(fields.env_key),
        requiresOpenAIAuth: fields.requires_openai_auth === true,
      };
    });
  return { model: tomlString(config.model), modelProvider: tomlString(config.model_provider), providers };
}

function readText(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

export function readCodexModelProvider(home: string, profile?: string): string | undefined {
  const providerIn = (file: string) => parseCodexToml(readText(join(home, file)) ?? "").modelProvider;
  const profileProvider = profile && !/[\\/:]/.test(profile) ? providerIn(profile + ".config.toml") : undefined;
  return profileProvider ?? providerIn("config.toml");
}

function listDir(path: string): string[] {
  try {
    return readdirSync(path);
  } catch {
    return [];
  }
}

function providerName(provider: string, known: Map<string, CodexProvider>): string {
  return known.get(provider)?.name || provider;
}

function niceLabel(model: string, provider: string, known: Map<string, CodexProvider>, named: Map<string, string>): string {
  const encoded = encodeCodexSelection(provider, model);
  if (named.has(encoded)) return named.get(encoded)!;
  const host = providerName(provider, known);
  const label = provider === OFFICIAL_CODEX_PROVIDER ? replacedModelLabel("codex", model) ?? model : model;
  return host === provider ? label : `${label} (${host})`;
}

function collectCatalogNames(home: string): Map<string, string> {
  const named = new Map<string, string>();
  for (const file of listDir(join(home, "model-catalogs"))) {
    if (!file.endsWith(".json")) continue;
    const provider = basename(file, ".json").replace(/-models$/, "");
    if (!PROVIDER_ID.test(provider)) continue;
    const raw = readText(join(home, "model-catalogs", file));
    if (!raw) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }
    const records = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === "object" && Array.isArray((parsed as { models?: unknown }).models)
        ? (parsed as { models: unknown[] }).models
        : parsed && typeof parsed === "object" && Array.isArray((parsed as { data?: unknown }).data)
          ? (parsed as { data: unknown[] }).data
          : [];
    for (const record of records) {
      if (!record || typeof record !== "object") continue;
      const row = record as { slug?: unknown; id?: unknown; display_name?: unknown; name?: unknown };
      const slug = typeof row.slug === "string" ? row.slug : typeof row.id === "string" ? row.id : "";
      if (!MODEL_ID.test(slug)) continue;
      const label = typeof row.display_name === "string" ? row.display_name : typeof row.name === "string" ? row.name : "";
      if (label) named.set(encodeCodexSelection(provider, slug), label);
    }
  }
  return named;
}

function idsFromModelsPayload(payload: unknown): string[] {
  const records = Array.isArray(payload)
    ? payload
    : payload && typeof payload === "object" && Array.isArray((payload as { data?: unknown }).data)
      ? (payload as { data: unknown[] }).data
      : payload && typeof payload === "object" && Array.isArray((payload as { models?: unknown }).models)
        ? (payload as { models: unknown[] }).models
        : [];
  return records.flatMap((record) => {
    if (typeof record === "string") return MODEL_ID.test(record) ? [record] : [];
    if (!record || typeof record !== "object") return [];
    const id = (record as { id?: unknown; slug?: unknown }).id ?? (record as { slug?: unknown }).slug;
    return typeof id === "string" && MODEL_ID.test(id) ? [id] : [];
  });
}

async function probeProviderModels(
  provider: CodexProvider,
  env: Record<string, string | undefined>,
  fetchImpl: typeof fetch,
): Promise<string[]> {
  if (!provider.baseUrl) return [];
  const url = `${provider.baseUrl.replace(/\/$/, "")}/models`;
  const headers: Record<string, string> = {};
  if (provider.envKey && env[provider.envKey]) {
    headers.Authorization = `Bearer ${env[provider.envKey]}`;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1000);
  timer.unref?.();
  try {
    const response = await fetchImpl(url, { signal: controller.signal, headers });
    if (!response.ok) return [];
    return idsFromModelsPayload(await response.json());
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

/** Keep Astra in the compact picker's suggested rows during rollout. */
export function withSuggestedCodexAstra(catalog: ModelCatalog): ModelCatalog {
  const live = catalog.options.find((option) => option.id === CODEX_ASTRA.id);
  const row = live && live.label !== "GPT-6.3-Astra" ? live : CODEX_ASTRA;
  return { ...catalog, options: [row, ...catalog.options.filter((option) => option.id !== CODEX_ASTRA.id)] };
}

/** A live catalog can still list an id Wink replaced; show the replacement, once, under a live row's own label when it has one. */
export function withCurrentCodexModels(catalog: ModelCatalog): ModelCatalog {
  const listed = new Set<string>();
  const options = catalog.options.flatMap((option) => {
    if (option.custom) return [option];
    const id = currentModel("codex", option.id);
    if (listed.has(id) || (id !== option.id && catalog.options.some((other) => other.id === id))) return [];
    listed.add(id);
    return [id === option.id ? option : { id, label: replacedModelLabel("codex", id) ?? id }];
  });
  return { default: currentModel("codex", catalog.default), options };
}

const cachedModels = z.object({ models: z.array(z.unknown()) });
const cachedModel = z.object({
  slug: z.string(),
  context_window: z.number().int().positive(),
  effective_context_window_percent: z.number().positive().max(100).optional(),
});

/** The usable window the Codex CLI records for each of its models. */
function cachedContextWindows(home: string): Map<string, number> {
  const windows = new Map<string, number>();
  try {
    for (const entry of cachedModels.parse(JSON.parse(readFileSync(join(home, "models_cache.json"), "utf8"))).models) {
      const model = cachedModel.safeParse(entry).data;
      if (model) windows.set(model.slug, Math.floor(model.context_window * (model.effective_context_window_percent ?? 100) / 100));
    }
  } catch {
    // no cache yet: the rows keep the fallback window
  }
  return windows;
}

/** Official rows planned on the window Codex really gives them, not the 128k fallback. */
function withCodexContextWindows(catalog: ModelCatalog, home: string): ModelCatalog {
  const windows = cachedContextWindows(home);
  if (!windows.size) return catalog;
  return {
    ...catalog,
    options: catalog.options.map((option) => {
      const window = option.custom || option.contextWindow ? undefined : windows.get(option.id);
      return window ? { ...option, contextWindow: window } : option;
    }),
  };
}

/** Local slugs Codex already knows, plus the official cloud rows. */
export async function readCodexModelCatalog(
  env: Record<string, string | undefined> = process.env,
  fetchImpl: typeof fetch = fetch,
  cli?: string,
  policy?: CodexCatalogPolicy,
): Promise<ModelCatalog> {
  const advertised = cli ? await readCodexAppServerModelCatalog(cli, env, 8_000, policy) : null;
  const catalog = advertised ? withSuggestedCodexAstra(withCurrentCodexModels(advertised)) : STATIC_CODEX_MODELS;
  if (policy?.account) {
    // accountLaunch has already replaced CODEX_HOME in the CLI environment.
    const home = policy.baseHome ?? codexHome({ ...env, CODEX_HOME: process.env.CODEX_HOME });
    const directory = canonicalAccountHome(home) + sep;
    const privateHomes = [policy.account.home, join(DATA_DIR, "accounts"), join(DATA_DIR, CODEX_CREDIT_ID)];
    if (privateHomes.some((root) => directory.startsWith(canonicalAccountHome(root) + sep))) return catalog;
    // Check the file too. Either the home or the cache can be a link.
    try {
      const cache = canonicalAccountHome(realpathSync(join(home, "models_cache.json")));
      for (const root of privateHomes) {
        let physical = root;
        try { physical = realpathSync(root); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") return catalog; }
        if (cache.startsWith(canonicalAccountHome(physical) + sep)) return catalog;
      }
    } catch { return catalog; }
    return withCodexContextWindows(catalog, home);
  }
  const home = codexHome(env);
  const official = withCodexContextWindows(catalog, home);
  const mainText = readText(join(home, "config.toml"));
  if (!mainText) return mergeLocalInject(official, env, fetchImpl);

  const main = parseCodexToml(mainText);
  // thread/start uses the active config. A cached slug or a provider in a
  // different profile is not evidence of this CLI's destination.
  const providerLoopback = Object.fromEntries(main.providers.flatMap(({ id, baseUrl }) =>
    baseUrl ? [[id, isAllowedOrigin(baseUrl)]] : [],
  ));
  if (main.model && (!main.modelProvider || main.modelProvider === OFFICIAL_CODEX_PROVIDER)) main.model = currentModel("codex", main.model);
  const known = new Map(main.providers.map((provider) => [provider.id, provider]));
  const named = collectCatalogNames(home);
  const extras: Array<{ provider: string; model: string }> = [];

  const remember = (provider: string | undefined, model: string | undefined) => {
    if (!provider || !model) return;
    if (provider === OFFICIAL_CODEX_PROVIDER) model = currentModel("codex", model);
    if (!PROVIDER_ID.test(provider) || !MODEL_ID.test(model)) return;
    // A local provider may expose the same slug as an official OpenAI model.
    // Keep that provider-qualified row; otherwise selecting the configured
    // default would decode the bare slug back to the OpenAI provider.
    if (
      provider === OFFICIAL_CODEX_PROVIDER &&
      official.options.some((option) => option.id === model)
    ) return;
    extras.push({ provider, model });
  };

  remember(main.modelProvider, main.model);

  for (const file of listDir(home)) {
    if (!file.endsWith(".config.toml")) continue;
    const profile = parseCodexToml(readText(join(home, file)) ?? "");
    for (const provider of profile.providers) {
      if (!known.has(provider.id)) known.set(provider.id, provider);
    }
    remember(profile.modelProvider ?? main.modelProvider, profile.model);
  }

  for (const [encoded, _label] of named) {
    const decoded = decodeCodexSelection(encoded);
    if (decoded.model && decoded.modelProvider) remember(decoded.modelProvider, decoded.model);
  }

  const live = await Promise.all(
    [...known.values()].map(async (provider) => {
      const ids = await probeProviderModels(provider, env, fetchImpl);
      return ids.map((model) => ({ provider: provider.id, model }));
    }),
  );
  for (const row of live.flat()) remember(row.provider, row.model);

  const options = official.options.map((option) => ({ ...option }));
  const seen = new Set(options.map((option) => option.id));
  for (const extra of extras) {
    const id = encodeCodexSelection(extra.provider, extra.model);
    if (seen.has(id)) continue;
    seen.add(id);
    options.push({
      id,
      label: niceLabel(extra.model, extra.provider, known, named),
      custom: true,
    });
  }

  const configured = main.model && main.modelProvider
    ? main.modelProvider === OFFICIAL_CODEX_PROVIDER &&
      official.options.some((option) => option.id === main.model)
      ? main.model
      : encodeCodexSelection(main.modelProvider, main.model)
    : main.model && seen.has(main.model)
      ? main.model
      : null;

  return mergeLocalInject(
    {
      default: configured && seen.has(configured) ? configured : official.default,
      providerLoopback,
      openAIAuthProviders: main.providers.filter((provider) => provider.requiresOpenAIAuth).map((provider) => provider.id),
      options,
    },
    env,
    fetchImpl,
  );
}
