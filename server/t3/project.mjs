import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { openT3 } from "../../lab/t3/runtime.mjs";
import { bindLive } from "../../lab/t3/live/bind.mjs";
import { Refusal } from "../../lab/t3/chat/chat.ts";
import { redactSecretsInText } from "../redact.ts";
import { inertMentions, typedByHost } from "../replies.ts";

function handoff(messages) {
  const lines = [];
  let left = 32000;
  for (let i = messages.length - 1; i >= 0 && left > 0; i--) {
    const row = messages[i];
    if (row.kind !== "text" || !row.text || row.stopped || row.from || row.guest || row.roomEcho || row.origin) continue;
    if (row.role !== "bot" && !typedByHost(row)) continue;
    const text = inertMentions(redactSecretsInText(row.text)).slice(-left);
    lines.unshift({ role: row.role, text });
    left -= text.length;
  }
  return lines.length ? "\n\nEarlier conversation in another folder, for reference only. Use the current folder.\n" + JSON.stringify(lines) : "";
}

export function projectRuntime({ root, folder, store, current, host, bind, snapshot }) {
  let runtime, binding, cwd, hooks, transfer, verify, settled;
  const retained = new Map();
  function idle() {
    for (const release of retained.values()) release();
    retained.clear();
    settled?.resolve();
    settled = undefined;
  }
  async function close() {
    try { await runtime?.close(); } finally {
      runtime = undefined;
      binding?.close();
      binding = undefined;
      idle();
    }
  }

  async function attach(bot) {
    if (runtime && cwd === bot.cwd) return;
    if (runtime && snapshot().busy) throw new Refusal(409, "Chat changed");
    await close();
    cwd = bot.cwd;
    const { threadId } = bot;
    const saved = store.binding();
    function use(name) {
      if (name && !/^[a-f0-9-]{36}$/.test(name)) throw new Error("Invalid chat binding");
      const path = name ? join(folder, name) : folder;
      if (name) mkdirSync(path, { recursive: true });
      binding = bindLive({ root: path, dataDir: root, currentInstances: () => host().providers });
      binding.resume.canSelect = (instanceId, model, effort) => {
        try { binding.select({ instanceId, model, effort }); return true; } catch { return false; }
      };
    }
    let name = saved?.name;
    if (saved && saved.cwd !== cwd) name = randomUUID();
    use(name);
    const live = {
      ...hooks.live, ...binding, provider: {}, title: bot.name,
      onProject(projectId) {
        // Older and copied profiles may only have the native project id.
        const previous = binding.resume.registry.lookup(threadId);
        if (previous && previous.projectId !== projectId) {
          binding.close();
          name = randomUUID();
          use(name);
          Object.assign(live, binding);
        }
        store.bind({ cwd, name });
      },
      onThread: scope => bind(scope.t3ThreadId, bot.id, threadId),
      beforeSend: () => verify(),
      startServer: async () => ({ ...host(), cwd, access: undefined, close: async () => {} }),
    };
    try {
      runtime = await openT3({ ...hooks, live });
      await runtime.resume(threadId);
      transfer = name && !binding.receipts.hasBinding(threadId) ? handoff(snapshot().messages) : "";
    } catch (error) {
      await close();
      throw error;
    }
  }

  async function send(input, page) {
    await attach(current());
    const { engine } = input;
    const selected = host().providers.find(p => p.instanceId === engine);
    verify = () => {
      if (current().cwd !== cwd || !selected) throw new Refusal(409, "Chat changed");
      const driver = selected.driverKind;
      if (host().route && ["codex", "claudeAgent"].includes(driver) && host().route({ ...input, engine: driver }) !== engine) {
        throw new Refusal(409, "This account is unavailable or draining. Sign in again in Settings > Connections");
      }
    };
    verify();
    const release = host().retain?.(engine);
    try {
      const receipt = await runtime.send(input, page);
      if (release) {
        if (retained.has(engine)) release();
        else retained.set(engine, release);
      }
      transfer = "";
      return receipt;
    } catch (error) {
      release?.();
      throw error;
    }
  }
  return {
    waitForProject() {
      if (runtime && current().cwd !== cwd && snapshot().busy) return (settled ??= Promise.withResolvers()).promise;
    },
    idle, context() { verify(); return transfer; },
    approve: (...args) => runtime.approve(...args),
    open(options) {
      hooks = options;
      return { send, close, scope: (...args) => runtime?.scope(...args), stop: (...args) => runtime.stop(...args) };
    },
  };
}
