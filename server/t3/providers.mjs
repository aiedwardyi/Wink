import { hostCatalog } from "../../lab/t3/live/host-catalog.mjs";
import { catalog } from "../../lab/t3/live/models.mjs";
import { Refusal } from "../../lab/t3/chat/chat.ts";
import { exhaustedWindow } from "../drivers/rate-limits.ts";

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

export function providerSettings(base, save, claude, codex) {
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
          ...(driver === "codex" && { setupMode: "existing" }),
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

  function retain(id) {
    using.set(id, (using.get(id) ?? 0) + 1);
    return () => {
      const remaining = using.get(id) - 1;
      if (remaining) using.set(id, remaining);
      else using.delete(id);
    };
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
    if (!account) throw new Refusal(409, "This account is unavailable or draining. Sign in again in Settings > Connections");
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
    if (providers.some(p => p.auth?.status === "unknown" && /checking|not been checked/i.test(p.message))) return {};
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
    };
    return api;
  };
}
