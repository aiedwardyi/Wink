import { randomUUID } from "node:crypto";
import { nativeIds, sharedIds } from "./instance-ids.ts";
import { grokShrinkEnvironment } from "./shrink.cjs";
import { geminiChatAuth, GEMINI_KEY_SETTINGS } from "../gemini-key-mode.ts";
import { hostCatalog, recheckProvider } from "../../lab/t3/live/host-catalog.mjs";
import { reason } from "./reason.mjs";
import { catalog } from "../../lab/t3/live/models.mjs";
import { Refusal } from "../../lab/t3/chat/chat.ts";
import { exhaustedWindow } from "../drivers/rate-limits.ts";
import { NATIVE_PROMPT_BUDGET_CAP } from "../turn-context.ts";

// Claude compacts 33k tokens before this window ends. Its own 1M window lets a chat grow to 967k,
// and asks a question before resuming a big one, which stops a turn nobody is there to answer.
const claudeLimits = { autoCompactWindow: String(NATIVE_PROMPT_BUDGET_CAP + 33_000), idleCompaction: "off" };

export const providerId = row => nativeIds.get(row.id) ?? row.id;
const selected = (engine, group, row) => engine === "claudeAgent" || row.id === group.main;

export function signedOutSelection(instanceId, { claudeAccounts, codexAccounts, grokAccounts }) {
  const engine = nativeIds.get(instanceId) ?? instanceId;
  const group = engine === "codex" ? codexAccounts?.() : engine === "grokAgent" ? grokAccounts?.()
    : engine === "claudeAgent" ? claudeAccounts?.() : undefined;
  return group && !group.accounts.some(row => row.ready && selected(engine, group, row));
}

function ordered({ accounts, main, order = [] }) {
  const rank = id => id === main ? -1 : order.includes(id) ? order.indexOf(id) : order.length;
  return accounts.filter(row => row.ready).sort((a, b) => rank(a.id) - rank(b.id));
}

function signedOut(instanceId) {
  const names = { codex: "Codex", grokAgent: "Grok", claudeAgent: "Claude", gemini: "Gemini" };
  return { instanceId, driverKind: instanceId, displayName: names[instanceId],
    snapshot: { state: "unavailable", authenticated: false }, capabilities: {}, models: { default: "", options: [] } };
}

// Share one demand-driven recovery after a failed or empty startup check.
const recovering = new WeakMap();
export async function ensureCatalog(host) {
  if (!host) throw new Refusal(503, "Chat engine unavailable");
  if (host.instances?.length || !host.refresh) return;
  if (recovering.has(host)) return recovering.get(host);
  const check = (async () => {
    if (host.checking) {
      try { await host.checking; }
      catch (error) { console.warn("Initial engine list unavailable", reason(error)); }
      if (host.instances.length) return;
    }
    try { await host.refresh(); }
    catch (error) {
      console.warn("Engine list refresh failed", reason(error));
      throw new Refusal(503, /timed out/i.test(error.message)
        ? "Loading chat engines timed out. Try again." : "Could not load chat engines. Try again.");
    }
    // A successful refresh can list signed-out accounts without any usable models.
    if (!host.instances.length && !host.display?.length) throw new Refusal(503, "No chat engines are available right now. Check Settings > Connections.");
  })().finally(() => recovering.delete(host));
  recovering.set(host, check);
  return check;
}

/**
 * The engine's first check gives up on a program that starts slowly, and it cannot see a sign-in made later.
 * Wink's own check of that program can have given up too, which turns its accounts off here.
 * So before a chat hears that its engine is missing, both are checked again.
 */
export async function ensureListed(host, engine) {
  await ensureCatalog(host);
  const listed = () => host.instances?.some(row => row.instanceId === engine);
  if (!host.recheck) return;
  try {
    await host.reach?.(engine);
    if (listed() && !host.changed?.(engine)) return;
    await host.refresh();
    if (!listed()) await host.recheck(engine);
  } catch (error) {
    console.warn("Engine check failed", reason(error));
  }
}

// How the engine words a check that is still running. One that ended without an answer says "Timed out while checking ...".
const stillChecking = /^checking\b|not been checked/i;

export function providerSettings(base, save, claude, codex, retainAccount, { grokAccounts, gemini } = {}) {
  const using = new Map();
  const local = new WeakMap();
  let settings, snapshot, pending;
  let keyId = "geminiKey", previousKey;
  function geminiAccount() {
    const cfg = gemini();
    const useKey = geminiChatAuth({ gemini: cfg }) === "key";
    const key = useKey ? cfg?.apiKey?.trim() : undefined;
    if (key && previousKey && key !== previousKey) keyId = "geminiKey_" + randomUUID();
    if (key) previousKey = key;
    const main = useKey ? keyId : "gemini";
    return { main, accounts: [{ id: main, ready: !useKey || Boolean(key), key }] };
  }
  const groups = () => ({
    claudeAgent: claude(), ...(codex && { codex: codex() }),
    ...(grokAccounts && { grokAgent: grokAccounts() }), ...(gemini && { gemini: geminiAccount() }),
  });

  function configure(connected) {
    const next = typeof base === "function" ? base() : { ...base };
    for (const [driver, group] of Object.entries(groups())) {
      const template = next[driver];
      if ((driver === "grokAgent" || driver === "gemini") && !template) continue;
      next[driver] = { ...template, enabled: false };
      for (const account of group.accounts) {
        const id = providerId(account);
        if (!account.ready || (id !== driver && !account.home && !account.key)) continue;
        if (driver === "gemini") {
          // Publish a key launch only once the private pipe to the preload is open.
          if (account.key && !connected) continue;
          next[id] = account.key ? { ...template,
            config: { ...template.config, commandArgs: [...template.config.commandArgs, "--settings", JSON.stringify(GEMINI_KEY_SETTINGS)] },
            environment: [...template.environment, { name: "WINK_GEMINI_KEY_ID", value: id, sensitive: false }],
          } : template;
          local.set(next[id], { driver, key: account.key });
          continue;
        }
        if (driver === "grokAgent") {
          next[id] = { ...template, environment: grokShrinkEnvironment(account.home) };
          local.set(next[id], { driver, home: account.home });
          continue;
        }
        next[id] = { driver, enabled: true, config: {
          ...(driver === "codex" ? { setupMode: "existing" } : claudeLimits),
          ...(account.home && { homePath: account.home }),
        } };
      }
    }
    // T3 retires a removed instance. Keep its driver alive until the last
    // accepted turn settles, but exclude it from new routes immediately.
    for (const id of using.keys()) next[id] = settings[id];
    if (JSON.stringify(next) === JSON.stringify(settings)) return;
    const keys = {};
    for (const [id, entry] of Object.entries(next)) {
      const key = local.get(entry)?.key;
      if (key) keys[id] = { key, path: entry.config.commandPath };
    }
    const saved = save(next, keys);
    if (saved?.then) return saved.then(() => { settings = next; });
    settings = next;
  }

  const releases = new Set();
  function retain(id) {
    const drop = retainAccount?.(local.get(settings[id])?.driver === "gemini" ? "antigravity" : sharedIds.get(id) ?? id);
    using.set(id, (using.get(id) ?? 0) + 1);
    const release = () => {
      if (!releases.delete(release)) return;
      drop?.();
      const remaining = using.get(id) - 1;
      if (remaining) using.set(id, remaining);
      else using.delete(id);
    };
    releases.add(release);
    return release;
  }

  function candidates(group, engine, model, effort) {
    return ordered(group).filter(row => {
      const id = providerId(row);
      const home = local.get(settings[id])?.home ?? settings[id]?.config?.homePath;
      return selected(engine, group, row) &&
        home === (row.home || undefined) &&
        snapshot?.native.some(p => p.instanceId === id && p.driverKind === engine && (!model ||
          p.models.options.some(m => m.id === model && (!effort || m.effortLevels?.includes(effort)))));
    });
  }

  function route({ engine, model, effort }) {
    const driver = local.get(settings[engine])?.driver ?? engine;
    const accounts = groups();
    if (!Object.hasOwn(accounts, driver)) return engine;
    const group = driver === engine ? accounts[driver] : { ...accounts[driver], main: engine };
    const available = candidates(group, driver, model, effort);
    const account = available.find(row => !exhaustedWindow(row.windows)) ?? available[0];
    if (!account) {
      const ready = group.accounts.some(row => (row.ready || row.unanswered) && selected(driver, group, row));
      throw new Refusal(409, ready ? "This account or model is unavailable right now. Try again."
        : "Sign in again in Settings > Connections");
    }
    return providerId(account);
  }

  function screenInstance(engine) {
    const group = groups()[engine];
    if (!group) return settings[engine]?.enabled ? engine : undefined;
    const available = ordered(group).filter(row => settings[providerId(row)]?.enabled && selected(engine, group, row));
    const account = available.find(row => !exhaustedWindow(row.windows)) ?? available[0];
    return account && providerId(account);
  }

  function read(config) {
    const providers = config.providers.filter(p => settings[p.instanceId]?.enabled && p.enabled);
    for (const [id, entry] of Object.entries(settings)) {
      if (entry.enabled && (entry.driver === "claudeAgent" || codex && entry.driver === "codex" || entry.driver === "acpRegistry") &&
          !providers.some(p => p.instanceId === id && p.driver === entry.driver)) return {};
    }
    if (providers.some(p => p.auth?.status === "unknown" && stillChecking.test(p.message))) return {};
    const rows = providers.map(p => {
      const account = local.get(settings[p.instanceId]);
      return account ? { ...p, driver: account.driver } : p;
    });
    return { instances: { config, providers: rows, native: catalog({ ...config, providers: rows }) } };
  }

  function picker(accounts) {
    const { providers } = snapshot;
    const visible = providers.filter(p => !Object.hasOwn(accounts, p.driver));
    for (const [driver, group] of Object.entries(accounts)) {
      const chosen = candidates(group, driver)[0];
      if (!chosen) continue;
      const provider = providers.find(p => p.instanceId === providerId(chosen));
      visible.push({ ...provider, instanceId: driver });
    }
    return visible;
  }

  configure(false);
  return server => {
    const checks = new Map();
    let loaded;
    void server.closed?.then(() => { for (const release of releases) release(); });
    async function load() {
      await configure(true);
      snapshot = await hostCatalog(server, read);
      const accounts = groups();
      loaded = { grokAgent: accounts.grokAgent?.main, gemini: accounts.gemini?.main };
      api.providers = snapshot.native;
      api.modes = new Map(snapshot.providers.map(p => [p.instanceId, p.supportedRuntimeModes]));
      const visible = picker(accounts);
      // A saved bot can name a login directly. The picker still shows one Grok entry.
      const explicit = new Set(accounts.grokAgent?.accounts.filter(row => row.ready && row.id !== "grok").map(row => row.id));
      const pinned = snapshot.providers.filter(p => p.driver === "grokAgent" && explicit.has(p.instanceId));
      api.instances = catalog({ ...snapshot.config, providers: [...visible, ...pinned] });
      api.display = api.instances.filter(p => !explicit.has(p.instanceId));
      for (const engine of Object.keys(accounts)) {
        if (!api.instances.some(p => p.instanceId === engine)) api.display.push(signedOut(engine));
      }
    }
    const api = {
      route, retain, screenInstance, instances: [], providers: [],
      changed(engine) {
        const group = engine === "gemini" ? gemini && geminiAccount() : engine === "grokAgent" && grokAccounts?.();
        return group && (group.main !== loaded?.[engine] || !screenInstance(engine));
      },
      refresh() {
        const job = (pending ?? Promise.resolve()).then(load);
        pending = job.catch(() => {});
        return job;
      },
      // Every chat that waits for the same account shares one check.
      async recheck(engine) {
        const id = screenInstance(engine);
        if (!id) return;
        if (!checks.has(id)) checks.set(id, recheckProvider(server, id).then(api.refresh).finally(() => checks.delete(id)));
        return checks.get(id);
      },
    };
    return api;
  };
}
