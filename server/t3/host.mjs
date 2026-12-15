import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import { freePort, launchConfigured } from "../../lab/t3/runtime/host.mjs";
import { verify } from "../../lab/t3/runtime/release.mjs";
import { chatRuntime } from "./platform.ts";
import { writeFileAtomic } from "../atomic.ts";
import { providerId, providerSettings } from "./providers.mjs";
import { chatUsageLimit, exhaustedWindow } from "../drivers/rate-limits.ts";

const enabled = ["codex", "claudeAgent", "muse"];
const disabled = ["fx", "opencode", "kiro", "pi", "acpRegistry", "cursor", "antigravity"];

const contextLife = 3600000;

/** `contexts` outlives one engine: a message that waited while the engine exited still needs its instructions. */
export async function startHost(root, mcpServers, claudeAccounts, codexAccounts, contexts = new Map()) {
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
  for (const [id, displayName, binary, ...commandArgs] of [
    ["gemini", "Gemini", "agy", "acp"], ["grokAgent", "Grok", "grok", "agent", "stdio"],
  ]) {
    const file = process.platform === "win32" ? binary + ".exe" : binary;
    const commandPath = process.env.PATH.split(delimiter).filter(isAbsolute).map(dir => join(dir, file)).find(existsSync);
    if (commandPath) providerInstances[id] = { driver: "acpRegistry", displayName, enabled: true,
      config: { source: "local", commandPath, commandArgs } };
  }
  const connect = providerSettings(providerInstances, providerInstances => writeFileAtomic(join(userData, "settings.json"), JSON.stringify({
    providerInstances, mcpServers, promptSuggestionsEnabled: false, automaticGitFetchInterval: 0,
    defaultRuntimeMode: "approval-required", backgroundCompactionEnabled: true,
    continueThreadsAfterServerUpdate: false,
  })), claudeAccounts, codexAccounts);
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
    const providers = connect(server);
    await providers.refresh();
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
    return Object.assign(providers, server, { usageLimit, prepare });
  } catch (error) {
    await server.close();
    throw error;
  }
}
