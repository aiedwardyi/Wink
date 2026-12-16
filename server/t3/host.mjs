import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { createPickup } from "./pickup.mjs";
import { freePort, launchConfigured } from "../../lab/t3/runtime/host.mjs";
import { verify } from "../../lab/t3/runtime/release.mjs";
import { chatRuntime } from "./platform.ts";
import { writeFileAtomic } from "../atomic.ts";
import { augmentedPath } from "../env-path.ts";
import { reason } from "./reason.mjs";
import { geminiShrinkEnvironment, grokShrinkEnvironment } from "./shrink.cjs";
import { ensureCatalog, providerId, providerSettings } from "./providers.mjs";
import { chatUsageLimit, exhaustedWindow } from "../drivers/rate-limits.ts";

const enabled = ["codex", "claudeAgent", "muse"];
const disabled = ["fx", "opencode", "kiro", "pi", "acpRegistry", "cursor", "antigravity"];

// What the engine and the programs it starts see of this computer.
export function engineEnv(source, home, port) {
  return {
    ...Object.fromEntries(Object.entries(source).filter(([key]) =>
      /^(SystemRoot|windir|ComSpec|PATH|PATHEXT|HOME|USERPROFILE|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|ProgramData|ProgramFiles(?:\(x86\))?|TEMP|TMP|USERNAME|CODEX_HOME|CLAUDE_CONFIG_DIR|GROK_HOME)$/i.test(key))),
    T3CODE_HOME: home, T3CODE_NO_BROWSER: "true", T3CODE_TELEMETRY_ENABLED: "false",
    T3CODE_PORT_DISCOVERY: "0", T3CODE_HOST: "127.0.0.1", T3CODE_PORT: String(port),
    DO_NOT_TRACK: "1", NO_COLOR: "1", DISABLE_AUTOUPDATER: "1",
    // The engine gives Muse 4 seconds to start where the others get 20. Its whole check still ends inside the list's minute.
    T3CODE_MUSE_PROBE_TIMEOUT_MS: "15000",
    // Wink's synced memory is the bot's memory, and Wink shows live activity itself.
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", CLAUDE_CODE_SILENT_TURN_REMINDER: "0",
  };
}

// Prepare the verified binary and local sessions alongside account discovery.
// The serving process still waits for this profile's tools and account settings.
export function prepareHost(root) {
  const request = Promise.withResolvers();
  const host = launchHost(root, request.promise);
  host.catch(() => {}); // The first open observes any startup failure.
  return (mcpServers, claudeAccounts, contexts, options) => {
    request.resolve({ mcpServers, claudeAccounts, contexts, options });
    return host;
  };
}

export function startHost(root, mcpServers, claudeAccounts, contexts = new Map(), options = {}) {
  return launchHost(root, { mcpServers, claudeAccounts, contexts, options });
}

export function providerInstances() {
  const instances = Object.fromEntries([...enabled, ...disabled].map(driver =>
    [driver, { driver, enabled: enabled.includes(driver), config: driver === "codex" ? { setupMode: "existing" } : {} }]));
  const dirs = augmentedPath().split(delimiter).filter(isAbsolute);
  for (const [id, displayName, binary, ...commandArgs] of [
    ["gemini", "Gemini", "agy", "acp"], ["grokAgent", "Grok", "grok", "agent", "stdio"],
  ]) {
    const file = process.platform === "win32" ? binary + ".exe" : binary;
    const commandPath = dirs.map(dir => join(dir, file)).find(existsSync);
    if (commandPath) instances[id] = { driver: "acpRegistry", displayName, enabled: true,
      config: { source: "local", commandPath, commandArgs },
      environment: id === "grokAgent" ? grokShrinkEnvironment() : geminiShrinkEnvironment() };
  }
  return instances;
}

async function launchHost(root, request) {
  const runtime = chatRuntime();
  if (!runtime) throw new Error("Chat runtime unavailable on this platform");
  const binary = process.env.OMB_PACKAGED === "1"
    ? join(process.env.OMB_RESOURCES_PATH, "chat", runtime.binary)
    : resolve(import.meta.dirname, "../../dist-native/chat", "t3-0.1.16-" + runtime.target, runtime.binary);
  if (process.platform === "win32") await verify(binary, "52c0821f746e3711fad704f3f0233b7600aca0fa8d1f8018661f9c34bec682e8");
  const cwd = join(root, "work");
  const home = join(root, "t3");
  const userData = join(home, "userdata");
  await mkdir(cwd, { recursive: true });
  await mkdir(userData, { recursive: true });
  let connect, claudeAccounts, contexts, options;
  let pickup;
  async function configure() {
    const input = await request;
    ({ claudeAccounts, contexts, options } = input);
    const write = providerInstances => writeFileAtomic(join(userData, "settings.json"), JSON.stringify({
      providerInstances, mcpServers: input.mcpServers, promptSuggestionsEnabled: false, automaticGitFetchInterval: 0,
      defaultRuntimeMode: "approval-required", backgroundCompactionEnabled: true,
      continueThreadsAfterServerUpdate: false,
    }));
    let activeKeys = false;
    function save(instances, keys) {
      const active = Object.keys(keys).length > 0;
      if (active || activeKeys) return pickup.geminiKeys(keys).then(() => {
        activeKeys = active;
        write(instances);
      });
      write(instances);
    }
    connect = providerSettings(providerInstances, save, claudeAccounts, options.codexAccounts, options.retainAccount, options);
  }
  const port = await freePort();
  const env = engineEnv(process.env, home, port);
  const server = await launchConfigured({
    root, port, env, cwd, executable: binary, browser: true,
    beforeLaunch: configure,
    servingEnv: { NODE_OPTIONS: '--require="' + join(import.meta.dirname, "provider.cjs").replaceAll("\\", "/") + '"' },
    attach(child) {
      pickup = createPickup(root, options, contexts);
      pickup.attach(child);
    },
  }).catch(error => { pickup?.close(); throw error; });
  async function close() {
    try { await server.close(); } finally { pickup?.close(); }
  }
  try {
    const providers = connect(server);
    const catalog = providers.refresh();
    providers.checking = catalog;
    if (options.prepared) {
      // A saved conversation only needs the engine. Validate against the full
      // catalog before allowing a send or a model change.
      catalog.catch(error => console.warn("Engine discovery failed", reason(error))).finally(() => { providers.checking = undefined; });
    } else {
      await ensureCatalog(providers);
      providers.checking = undefined;
    }
    function usageLimit(engine, message) {
      const account = claudeAccounts().accounts.find(row => providerId(row) === engine);
      if (!account) return;
      const failure = exhaustedWindow(account.windows) && /Claude API rate limit reached/i.test(message)
        ? { type: "usage_limit_reached", message } : message;
      return chatUsageLimit("claude", failure, account.windows)?.usageLimit;
    }
    return Object.assign(providers, server, { usageLimit, reach: options.reach, prepareTurn: pickup?.prepareTurn, ended: pickup?.ended, cancelled: pickup?.cancelled, close });
  } catch (error) {
    await close();
    throw error;
  }
}
