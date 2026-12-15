import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import { freePort, launchConfigured } from "../../lab/t3/runtime/host.mjs";
import { verify } from "../../lab/t3/runtime/release.mjs";
import { chatRuntime } from "./platform.ts";
import { hostCatalog } from "../../lab/t3/live/host-catalog.mjs";
import { catalog } from "../../lab/t3/live/models.mjs";
import { Refusal } from "../../lab/t3/chat/chat.ts";
import { chatUsageLimit, exhaustedWindow } from "../drivers/rate-limits.ts";

const enabled = ["codex", "claudeAgent", "muse"];
const disabled = ["fx", "opencode", "kiro", "pi", "acpRegistry", "cursor", "antigravity"];

const providerId = account => account.id === "claude" ? "claudeAgent" : account.id;

function ordered({ accounts, main, order }) {
  const rank = id => id === main ? -1 : order.includes(id) ? order.indexOf(id) : order.length;
  return accounts.filter(row => row.ready).sort((a, b) => rank(a.id) - rank(b.id));
}

const contextLife = 3600000;

/** `contexts` outlives one engine: a message that waited while the engine exited still needs its instructions. */
export async function startHost(root, mcpServers, claudeAccounts, contexts = new Map()) {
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
  const providerInstances = Object.fromEntries([...enabled, ...disabled].map(driver =>
    [driver, { driver, enabled: enabled.includes(driver), config: driver === "codex" ? { setupMode: "existing" } : {} }]));
  providerInstances.claudeAgent.enabled = false;
  for (const account of claudeAccounts().accounts) {
    if (account.id !== "claude" && !account.home) continue;
    providerInstances[providerId(account)] = { driver: "claudeAgent", enabled: account.ready,
      config: account.home ? { homePath: account.home } : {} };
  }
  for (const [id, displayName, binary, ...commandArgs] of [
    ["gemini", "Gemini", "agy", "acp"], ["grokAgent", "Grok", "grok", "agent", "stdio"],
  ]) {
    const file = process.platform === "win32" ? binary + ".exe" : binary;
    const commandPath = process.env.PATH.split(delimiter).filter(isAbsolute).map(dir => join(dir, file)).find(existsSync);
    if (commandPath) providerInstances[id] = { driver: "acpRegistry", displayName, enabled: true,
      config: { source: "local", commandPath, commandArgs } };
  }
  await writeFile(join(userData, "settings.json"), JSON.stringify({
    providerInstances, mcpServers, promptSuggestionsEnabled: false, automaticGitFetchInterval: 0,
    defaultRuntimeMode: "approval-required", backgroundCompactionEnabled: true,
    // After the engine exits, the chat shows the reply as ended. The engine must not resume or resend it unseen.
    continueThreadsAfterServerUpdate: false,
  }));
  const port = await freePort();
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(SystemRoot|windir|ComSpec|PATH|PATHEXT|HOME|USERPROFILE|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|ProgramData|ProgramFiles(?:\(x86\))?|TEMP|TMP|USERNAME|CODEX_HOME|CLAUDE_CONFIG_DIR|GROK_HOME)$/i.test(key)));
  Object.assign(env, {
    T3CODE_HOME: home, T3CODE_NO_BROWSER: "true", T3CODE_TELEMETRY_ENABLED: "false",
    T3CODE_PORT_DISCOVERY: "0", T3CODE_HOST: "127.0.0.1", T3CODE_PORT: String(port),
    DO_NOT_TRACK: "1", NO_COLOR: "1", DISABLE_AUTOUPDATER: "1",
  });
  let input;
  const pending = new Map();
  const server = await launchConfigured({
    root, port, env, cwd, executable: binary, browser: true,
    servingEnv: { NODE_OPTIONS: '--require="' + join(import.meta.dirname, "provider.cjs").replaceAll("\\", "/") + '"' },
    attach(child) {
      input = child.stdin;
      input.on("error", () => {});
      for (const [id, { instructions, at }] of contexts) {
        if (Date.now() - at < contextLife) input.write(JSON.stringify({ id, instructions }) + "\n");
      }
      createInterface({ input: child.stdout }).on("line", line => {
        if (line.startsWith("wink:")) pending.get(line.slice(5))?.();
      });
    },
  });
  try {
    const { picker, native } = await hostCatalog(server, snapshot => {
      const providers = snapshot.providers.filter(p => p.enabled);
      if (!providers.length || providers.some(p => p.auth?.status === "unknown" &&
          /checking|not been checked/i.test(p.message))) return {};
      const native = catalog({ ...snapshot, providers });
      // Keep account ids out of the picker and saved model selections.
      const chosen = ordered(claudeAccounts()).find(row => native.some(p => p.instanceId === providerId(row)));
      const visible = providers.flatMap(p => p.driver !== "claudeAgent" ? [p]
        : chosen && p.instanceId === providerId(chosen) ? [{ ...p, instanceId: "claudeAgent" }] : []);
      return { instances: { native, picker: catalog({ ...snapshot, providers: visible }) } };
    });
    if (!picker.length) throw new Error("No available chat providers");
    function route({ engine, model }) {
      if (engine !== "claudeAgent") return engine;
      const available = ordered(claudeAccounts()).filter(row => native.some(p =>
        p.instanceId === providerId(row) && p.models.options.some(option => option.id === model)));
      const account = available.find(row => !exhaustedWindow(row.windows)) ?? available[0];
      if (!account) throw new Refusal(409, "This account is unavailable or draining. Sign in again in Settings > Connections");
      return providerId(account);
    }
    function usageLimit(engine, message) {
      const account = claudeAccounts().accounts.find(row => providerId(row) === engine);
      if (!account) return;
      const failure = exhaustedWindow(account.windows) && /Claude API rate limit reached/i.test(message)
        ? { type: "usage_limit_reached", message } : message;
      return chatUsageLimit("claude", failure, account.windows)?.usageLimit;
    }
    async function prepare(instructions, text) {
      const id = randomUUID();
      for (const [old, { at }] of contexts) if (Date.now() - at >= contextLife) contexts.delete(old);
      contexts.set(id, { instructions, at: Date.now() });
      try {
        await new Promise((resolve, reject) => {
          const timeout = setTimeout(() => reject(new Error("Provider context unavailable")), 5000);
          pending.set(id, () => { clearTimeout(timeout); resolve(); });
          input.write(JSON.stringify({ id, instructions }) + "\n");
        });
      } finally {
        pending.delete(id);
      }
      return { text: "[wink:" + id + "]\n" + text };
    }
    return { ...server, instances: picker, providers: native, route, usageLimit, prepare };
  } catch (error) {
    await server.close();
    throw error;
  }
}
