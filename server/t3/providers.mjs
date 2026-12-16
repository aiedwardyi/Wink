import { sharedIds } from "./instance-ids.ts";
import { hostCatalog, recheckProvider } from "../../lab/t3/live/host-catalog.mjs";
import { reason } from "./reason.mjs";
import { catalog } from "../../lab/t3/live/models.mjs";
import { Refusal } from "../../lab/t3/chat/chat.ts";
import { exhaustedWindow } from "../drivers/rate-limits.ts";
import { NATIVE_PROMPT_BUDGET_CAP } from "../turn-context.ts";

// Claude compacts 33k tokens before this window ends. Its own 1M window lets a chat grow to 967k,
// and asks a question before resuming a big one, which stops a turn nobody is there to answer.
const claudeLimits = { autoCompactWindow: String(NATIVE_PROMPT_BUDGET_CAP + 33_000), idleCompaction: "off" };

export const providerId = row => row.id === "claude" ? "claudeAgent" : row.id;

export function signedOutSelection(instanceId, { claudeAccounts, codexAccounts }) {
  const group = instanceId === "codex" ? codexAccounts?.()
    : instanceId === "claudeAgent" || instanceId === "claude" ? claudeAccounts?.() : undefined;
  return group && !group.accounts.some(row => row.ready && (instanceId !== "codex" || row.id === group.main));
}

function ordered({ accounts, main, order = [] }) {
  const rank = id => id === main ? -1 : order.includes(id) ? order.indexOf(id) : order.length;
  return accounts.filter(row => row.ready).sort((a, b) => rank(a.id) - rank(b.id));
}

function signedOut(instanceId) {
  return { instanceId, driverKind: instanceId, displayName: instanceId === "codex" ? "Codex" : "Claude",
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
    if (listed()) return;
    await host.refresh();
    if (!listed()) await host.recheck(engine);
  } catch (error) {
    console.warn("Engine check failed", reason(error));
  }
}

// How the engine words a check that is still running. One that ended without an answer says "Timed out while checking ...".
const stillChecking = /^checking\b|not been checked/i;

export function providerSettings(base, save, claude, codex, retainAccount) {
  const using = new Map();
  let settings, snapshot, pending;
  const groups = () => ({ claudeAgent: claude(), ...(codex && { codex: codex() }) });

  function configure() {
    const next = { ...base };
    for (const [driver, group] of Object.entries(groups())) {
      next[driver] = { ...base[driver], enabled: false };
      for (const account of group.accounts) {
        const id = providerId(account);
        if (!account.ready || (id !== driver && !account.home)) continue;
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
    save(next);
    settings = next;
  }

  const releases = new Set();
  function retain(id) {
    const drop = retainAccount?.(sharedIds.get(id) ?? id);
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
      return (engine !== "codex" || row.id === group.main) &&
        settings[id]?.config.homePath === (row.home || undefined) &&
        snapshot?.native.some(p => p.instanceId === id && p.driverKind === engine && (!model ||
          p.models.options.some(m => m.id === model && (!effort || m.effortLevels?.includes(effort)))));
    });
  }

  function route({ engine, model, effort }) {
    const accounts = groups();
    if (!Object.hasOwn(accounts, engine)) return engine;
    const available = candidates(accounts[engine], engine, model, effort);
    const account = available.find(row => !exhaustedWindow(row.windows)) ?? available[0];
    if (!account) {
      const ready = accounts[engine].accounts.some(row => (row.ready || row.unanswered) && (engine !== "codex" || row.id === accounts[engine].main));
      throw new Refusal(409, ready ? "This account or model is unavailable right now. Try again."
        : "Sign in again in Settings > Connections");
    }
    return providerId(account);
  }

  function screenInstance(engine) {
    const group = groups()[engine];
    if (!group) return settings[engine]?.enabled ? engine : undefined;
    const available = ordered(group).filter(row => settings[providerId(row)]?.enabled &&
      (engine !== "codex" || row.id === group.main));
    const account = available.find(row => !exhaustedWindow(row.windows)) ?? available[0];
    return account && providerId(account);
  }

  function read(config) {
    const providers = config.providers.filter(p => settings[p.instanceId]?.enabled && p.enabled);
    for (const [id, entry] of Object.entries(settings)) {
      if (entry.enabled && (entry.driver === "claudeAgent" || codex && entry.driver === "codex") &&
          !providers.some(p => p.instanceId === id && p.driver === entry.driver)) return {};
    }
    if (providers.some(p => p.auth?.status === "unknown" && stillChecking.test(p.message))) return {};
    return { instances: { config, providers, native: catalog({ ...config, providers }) } };
  }

  function picker(accounts) {
    const { config, providers } = snapshot;
    const visible = providers.filter(p => !Object.hasOwn(accounts, p.driver));
    for (const [driver, group] of Object.entries(accounts)) {
      const chosen = candidates(group, driver)[0];
      if (!chosen) continue;
      const provider = providers.find(p => p.instanceId === providerId(chosen));
      visible.push({ ...provider, instanceId: driver });
    }
    return catalog({ ...config, providers: visible });
  }

  configure();
  return server => {
    const checks = new Map();
    void server.closed?.then(() => { for (const release of releases) release(); });
    async function load() {
      configure();
      snapshot = await hostCatalog(server, read);
      const accounts = groups();
      api.providers = snapshot.native;
      api.modes = new Map(snapshot.providers.map(p => [p.instanceId, p.supportedRuntimeModes]));
      api.instances = picker(accounts);
      api.display = [...api.instances];
      for (const engine of Object.keys(accounts)) {
        if (!api.instances.some(p => p.instanceId === engine)) api.display.push(signedOut(engine));
      }
    }
    const api = {
      route, retain, screenInstance, instances: [], providers: [],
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
