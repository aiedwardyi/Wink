import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import { freePort, launchConfigured } from "../../lab/t3/runtime/host.mjs";
import { executable, name, verify } from "../../lab/t3/runtime/release.mjs";
import { hostCatalog } from "../../lab/t3/live/host-catalog.mjs";
import { catalog } from "../../lab/t3/live/models.mjs";

const enabled = ["codex", "claudeAgent", "muse"];
const disabled = ["fx", "opencode", "kiro", "pi", "acpRegistry", "cursor", "antigravity"];

export async function startHost(root, observe) {
  const binary = process.env.OMB_PACKAGED === "1"
    ? join(process.env.OMB_RESOURCES_PATH, "chat", "wink-chat.exe")
    : existsSync(executable) ? executable : resolve(import.meta.dirname,
      "../../../t3-join-1214/.omb-scratch", name, "t3.exe");
  await verify(binary, "52c0821f746e3711fad704f3f0233b7600aca0fa8d1f8018661f9c34bec682e8");
  const cwd = join(root, "work");
  const home = join(root, "t3");
  await mkdir(cwd, { recursive: true });
  await mkdir(join(home, "userdata"), { recursive: true });
  const providerInstances = Object.fromEntries([...enabled, ...disabled].map(driver =>
    [driver, { driver, enabled: enabled.includes(driver), config: driver === "codex" ? { setupMode: "existing" } : {} }]));
  for (const [id, displayName, binary, ...commandArgs] of [
    ["gemini", "Gemini", "agy.exe", "acp"], ["grokAgent", "Grok", "grok.exe", "agent", "stdio"],
  ]) {
    const commandPath = process.env.PATH.split(delimiter).filter(isAbsolute).map(dir => join(dir, binary)).find(existsSync);
    if (commandPath) providerInstances[id] = { driver: "acpRegistry", displayName, enabled: true,
      config: { source: "local", commandPath, commandArgs } };
  }
  await writeFile(join(home, "userdata/settings.json"), JSON.stringify({
    providerInstances, promptSuggestionsEnabled: false, automaticGitFetchInterval: 0,
    defaultRuntimeMode: "approval-required", backgroundCompactionEnabled: true,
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
      createInterface({ input: child.stdout }).on("line", line => {
        if (line.startsWith("wink:")) pending.get(line.slice(5))?.();
      });
    },
  });
  try {
    const instances = await hostCatalog(server, snapshot => {
      const providers = snapshot.providers.filter(p => p.enabled);
      observe?.(providers);
      if (!providers.length || providers.some(p => p.auth?.status === "unknown" &&
          /checking|not been checked/i.test(p.message))) return {};
      return { instances: catalog({ ...snapshot, providers }) };
    });
    if (!instances.length) throw new Error("No available chat providers");
    async function prepare(instructions, text) {
      const id = randomUUID();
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
    return { ...server, instances, prepare };
  } catch (error) {
    await server.close();
    throw error;
  }
}
