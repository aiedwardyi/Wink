import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { ensureCatalog } from "./providers.mjs";
import { openT3 } from "../../lab/t3/runtime.mjs";
import { createReceipts } from "../../lab/t3/live/receipts.mjs";
import { bindLive } from "../../lab/t3/live/bind.mjs";
import { Refusal } from "../../lab/t3/chat/chat.ts";
import { redactSecretsInText } from "../redact.ts";
import { inertMentions, typedByHost } from "../replies.ts";

function handoff(messages, branch) {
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
  const label = branch ? "Earlier conversation, for reference only." : "Earlier conversation in another folder, for reference only. Use the current folder.";
  return lines.length ? "\n\n" + label + "\n" + JSON.stringify(lines) : "";
}

export function projectRuntime({ root, folder, store, current, host, engine, bind, workers, rights, snapshot, verifyWake, exited }) {
  let watchedHost, runtime, binding, cwd, hooks, transfer, verify, settled, owner, screenEngine;
  const retained = new Map();
  function releaseAccounts() {
    for (const release of retained.values()) release();
    retained.clear();
  }
  function idle() {
    releaseAccounts();
    settled?.resolve();
    settled = undefined;
  }
  async function close() {
    watchedHost = undefined;
    try { await runtime?.close(); } finally {
      runtime = undefined;
      binding?.close();
      binding = undefined;
      idle();
    }
  }

  async function attach(bot) {
    if (runtime && !runtime.closed && cwd === bot.cwd) return;
    if (runtime && cwd !== bot.cwd && snapshot().busy) throw new Refusal(409, "Chat changed");
    await close();
    cwd = bot.cwd;
    const { threadId } = bot;
    let bound;
    function attachThread(scope, projection, policy) {
      // Resuming the same feed changes the projection, not the active turn's tool binding.
      if (policy || bound !== scope.t3ThreadId) {
        bind(scope.t3ThreadId, bot.id, threadId, policy?.depth);
        bound = scope.t3ThreadId;
      }
      workers.attach(projection, scope);
    }
    const saved = store.binding();
    function use(name) {
      if (name && !/^[a-f0-9-]{36}$/.test(name)) throw new Error("Invalid chat binding");
      const path = name ? join(folder, name) : folder;
      if (name) mkdirSync(path, { recursive: true });
      binding = bindLive({ root: path, dataDir: root, currentInstances: () => host().providers,
        onResume: (projection, scope) => attachThread(scope, projection) });
      binding.resume.canSelect = (instanceId, model, effort) => {
        try { binding.select({ instanceId, model, effort }); return true; } catch { return false; }
      };
    }
    let name = saved?.name;
    if (saved && saved.cwd !== cwd) name = randomUUID();
    use(name);
    const live = {
      ...hooks.live, ...binding, provider: {}, title: bot.name,
      // A new, empty thread can name the saved model while its provider is offline.
      // Sends still go through the account router and the validated selector.
      screenSelection(choice) {
        const { instanceId, model, effort } = choice;
        return binding.resume.canSelect(instanceId, model, effort) ? binding.select(choice) : { instanceId, model };
      },
      rights: rights && ((id, engine) => rights(id, current(), host().modes?.get(engine))),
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
      onThread: attachThread,
      isScreenInput: store.isNative,
      beforeSend: () => verify(),
      startServer: async () => server(host()),
    };
    function server(running) {
      if (watchedHost !== running) {
        watchedHost = running;
        void running.closed?.then(() => {
          if (watchedHost !== running) return;
          watchedHost = undefined;
          exited?.(running);
        });
      }
      return { ...running, cwd, spare: running.cwd, access: undefined, close: async () => {},
        async renew(requested) {
          const next = engine ? await engine(requested) : host();
          return { ...server(next), ...await next.renew() };
        },
      };
    }
    try {
      runtime = await (host().openT3 ?? openT3)({ ...hooks, live });
      await runtime.resume(threadId);
      transfer = name && !binding.receipts.hasBinding(threadId) ? handoff(snapshot().messages, store.binding()?.branch) : "";
    } catch (error) {
      await close();
      throw error;
    }
  }

  function accountOwner() {
    const running = host();
    if (owner !== running) {
      releaseAccounts();
      owner = running;
      void running.closed?.then(() => {
        if (owner !== running) return;
        owner = undefined;
        releaseAccounts();
      });
    }
    return running;
  }

  async function send(input, page) {
    await attach(current());
    const { engine } = input;
    const selected = host().providers.find(p => p.instanceId === engine);
    verify = () => {
      verifyWake?.();
      if (current().cwd !== cwd || !selected) throw new Refusal(409, "Chat changed");
      const driver = selected.driverKind;
      if (host().route && ["codex", "claudeAgent"].includes(driver) && host().route({ ...input, engine: driver }) !== engine) {
        throw new Refusal(409, "The selected account changed. Try again.");
      }
    };
    verify();
    const running = accountOwner();
    const release = running.retain?.(engine);
    try {
      const receipt = await runtime.send(input, page);
      if (release) {
        if (owner !== running || retained.has(engine)) release();
        else retained.set(engine, release);
      }
      if (!running.prepareTurn) transfer = "";
      return receipt;
    } catch (error) {
      release?.();
      throw error;
    }
  }
  return {
    get closed() { return !runtime || runtime.closed; },
    accepted: scope => binding?.receipts.accepted(scope) ?? new Map(),
    receipt(threadId, messageId) {
      const scope = binding?.resume.registry.lookup(threadId);
      if (scope) {
        for (const row of binding.receipts.accepted(scope).values()) if (row.winkId === messageId) return row;
      }
      if (binding?.receipts.pending(threadId).some(row => row.messageId === messageId)) return "pending";
    },
    recoverEdit(threadId, record) {
      const binding = store.binding();
      if (!binding?.rewind || !record) return;
      const { id, source, previous } = binding.rewind;
      if (!/^[a-f0-9-]{36}$/.test(binding.name)) throw new Error("Invalid chat binding");
      const path = join(folder, binding.name, "receipts");
      const ledger = existsSync(path) && createReceipts({ root: path, dataDir: root });
      let receipt;
      try { receipt = ledger && ledger.editReceipt(threadId, id); } finally { if (ledger) ledger.close(); }
      if (!receipt) return store.finishEdit(previous);
      // A reservation alone is uncertain. Keep that version, just as for a lost send response.
      const row = record.store.row(threadId, id) ?? record.store.branchMessage(threadId, source, receipt.text, id);
      if (!row) throw new Error("Missing edited prompt");
      if (receipt.native) {
        store.recoverNative(receipt.native);
        store.record({ kind: "message", message: row });
      }
      store.finishEdit();
    },
    async rewind(edit) {
      await close();
      const restore = store.bind({ cwd: current().cwd, name: randomUUID(), branch: true }, edit);
      return async () => {
        try { await close(); } finally { restore(); }
      };
    },
    waitForProject() {
      if (runtime && current().cwd !== cwd && snapshot().busy) return (settled ??= Promise.withResolvers()).promise;
    },
    async resume(threadId, initial) {
      await engine?.();
      const bot = current();
      if (initial && bot.autoApprove) host().prepareControl?.();
      await attach(bot);
      // A first open creates the native thread, so its model and effort need the
      // finished account check. A thread that already exists opens right away.
      const creating = initial && !binding.resume.registry.lookup(threadId);
      if (creating || (!initial && !host().checking)) await ensureCatalog(host());
      const scope = await runtime.resume(threadId, initial);
      screenEngine = initial?.instanceId ?? screenEngine;
      await runtime.refreshRights?.(threadId, screenEngine);
      return scope;
    },
    resumed(engine) {
      const running = accountOwner();
      if (!retained.has(engine) && running.retain) retained.set(engine, running.retain(engine));
    },
    idle, context() {
      if (current().cwd !== cwd) throw new Refusal(409, "Chat changed");
      return transfer;
    },
    transferred(previous) { if (transfer === previous) transfer = ""; },
    refreshRights(instanceId) {
      screenEngine = instanceId ?? screenEngine;
      return runtime?.refreshRights?.(current().threadId, screenEngine);
    },
    setModel: selection => runtime?.setModel?.(current().threadId, selection),
    approve: (...args) => runtime.approve(...args),
    open(options) {
      hooks = options;
      return { send, close, scope: (...args) => runtime?.scope(...args), stop: (...args) => runtime.stop(...args),
        async branch(...args) {
          await engine?.();
          await attach(current());
          return runtime.branch(...args);
        },
      };
    },
  };
}
