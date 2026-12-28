import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EventBus } from "../harness/bus.ts";

const dir = process.env.SINGLE_TURN_DIR!;
const opened = (name: string | undefined, run: () => void) => {
  if (!name || existsSync(join(dir, "holds", name))) return run();
  const timer = setInterval(() => {
    if (!existsSync(join(dir, "holds", name))) return;
    clearInterval(timer);
    run();
  }, 100);
};
const attach = EventBus.prototype.attach;
const seen = new WeakSet();
EventBus.prototype.attach = function (instances) {
  for (const { adapter, driverKind, instanceId } of instances) {
    if (seen.has(adapter)) continue;
    seen.add(adapter);
    const send = adapter.sendTurn.bind(adapter);
    let helper: { token: string; key: string } | undefined;
    const respond = adapter.respondToRequest.bind(adapter);
    adapter.respondToRequest = async (thread, id, decision) => {
      if (!id.startsWith("origin-")) return respond(thread, id, decision);
      appendFileSync(join(dir, "decisions"), id + " " + decision.behavior + "\n");
      if (decision.behavior === "deny" && decision.message) appendFileSync(join(dir, "notes"), id + " " + decision.message + "\n");
      return decision.behavior === "allow" ? "allowed-once" : "rejected";
    };
    adapter.sendTurn = input => {
      const probe = input.text.match(/hold:origin-(\w+)/)?.[1];
      if (probe) return send(input).then(start => {
        const requestId = "origin-" + probe;
        const ask = {
          type: "request.opened", requestType: "permission", provider: driverKind, providerInstanceId: instanceId,
          threadId: input.threadId, turnId: start.turnId, requestId, eventId: requestId, createdAt: new Date().toISOString(),
          tool: "mcp__computer__click", summary: "click button", approvalScope: "local-computer",
        } as const;
        this.publish(ask);
        this.publish({ ...ask, requestId: requestId + "-helper", background: true, unattended: !input.attended });
        this.publish({ ...ask, requestId: requestId + "-unmarked", background: true });
        this.publish({ ...ask, requestId: requestId + "-unknown", turnId: "unknown" });
        return start;
      });
      // hold:guard-<name> asks to delete outside and inside the turn's folder; ask:<botId>:<name> and delegate:<botId>:<name> pass a probe to a peer,
      // wake:<name> sets a wake with one, after:<gate> holds those until the gate opens, later:<gate> asks for a helper's delete once it opens
      const current = input.text.slice(Math.max(0, input.text.lastIndexOf("hold:guard-")));
      const guard = current.match(/hold:guard-(\w+)/)?.[1];
      if (guard) return send(input).then(start => {
        const outside = join(dir, "outside");
        mkdirSync(outside, { recursive: true });
        if (input.cwd) writeFileSync(join(input.cwd, "guard-keep.txt"), "keep");
        const asked = (kind: string) => ({
          type: "request.opened", requestType: "permission", provider: driverKind, providerInstanceId: instanceId,
          threadId: input.threadId, turnId: start.turnId, requestId: `origin-guard-${guard}-${kind}`, eventId: `origin-guard-${guard}-${kind}`,
          createdAt: new Date().toISOString(), tool: "Bash", summary: `delete probe ${kind}`,
        } as const);
        const out = `command\nrm -rf "${outside}"`;
        this.publish({ ...asked("out"), action: out });
        this.publish({ ...asked("ps"), tool: "PowerShell", action: `command\nRemove-Item -Recurse "${outside}"` });
        this.publish({ ...asked("big"), actionRefused: "too-large" });
        this.publish({ ...asked("keys"), summary: "cat ~/.ssh/id_rsa", action: "command\ncat ~/.ssh/id_rsa" });
        this.publish({ ...asked("in"), action: "command\nrm guard-keep.txt" });
        this.publish({ ...asked("clean"), action: "command\ngit clean -fdx" });
        this.publish({ ...asked("helper"), action: out, background: true, unattended: !input.attended, webhook: input.webhook });
        const late = current.match(/\blater:(\w+)/)?.[1];
        const env = (input.integrations?.agents && "env" in input.integrations.agents ? input.integrations.agents.env : undefined) ?? {};
        appendFileSync(join(dir, "guard-tools.ndjson"), JSON.stringify({ guard, search: env.OMB_OWNER_CHATS === "1", terminal: Boolean(input.integrations?.terminal) }) + "\n");
        const call = (route: string, body: Record<string, string | number>) => void fetch(`${env.OMB_HARNESS_URL}/api/internal/${route}`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${env.OMB_COMMS_TOKEN}` },
          body: JSON.stringify({ fromBotId: env.OMB_BOT_ID, fromThreadId: env.OMB_THREAD_ID, ...body }),
        }).catch(() => {});
        if (guard === "thanks") {
          appendFileSync(join(dir, "overlap"), JSON.stringify({
            attended: input.attended,
            sameToken: helper?.token === env.OMB_COMMS_TOKEN,
            liveHelper: helper && adapter.hasWebhookBackgroundWork?.(helper.key),
          }) + "\n");
        }
        if (late) {
          helper = { token: env.OMB_COMMS_TOKEN, key: input.threadId };
          opened(late, () => {
            this.publish({ ...asked("late"), action: out, background: true, unattended: !input.attended, webhook: input.webhook });
            call("wake", { at: new Date(Date.now() + 10 * 60_000).toISOString(), note: "hold:guard-latewake" });
            for (const [, route, botId] of current.matchAll(/\blate(ask|delegate):([\w-]+)/g)) {
              call(`${route}-bot`, { toBotId: botId, message: `hold:guard-late${route}`, depth: 0 });
            }
          });
        }
        opened(current.match(/\bafter:(\w+)/)?.[1], () => {
          for (const [, route, botId, name] of current.matchAll(/\b(ask|delegate):([\w-]+):(\w+)/g)) {
            call(`${route}-bot`, { toBotId: botId, message: `hold:guard-${name}`, depth: Number(env.OMB_TURN_DEPTH ?? 0) });
          }
          for (const [, name] of current.matchAll(/\bwake:(\w+)/g)) call("wake", { at: new Date(Date.now() + 10 * 60_000).toISOString(), note: `hold:guard-${name}` });
          for (const [, group, tag] of current.matchAll(/\bpost:(\w+):(\w+)/g)) {
            void fetch(`${env.OMB_HARNESS_URL}/api/internal/post-to-group`, {
              method: "POST",
              headers: { "content-type": "application/json", authorization: `Bearer ${env.OMB_COMMS_TOKEN}` },
              body: JSON.stringify({ group, text: `probe ${tag}` }),
            }).then((res) => appendFileSync(join(dir, "posts"), `${tag} ${res.status}\n`)).catch(() => {});
          }
        });
        return start;
      });
      if (input.text.includes("single-check")) {
        const tools = Object.entries(input.integrations ?? {}).map(([name, server]) => {
          if ((name !== "terminal" && name !== "agents") || !("args" in server)) return [name, ["*"]];
          const list = execFileSync(process.execPath, server.args, {
            env: { ...process.env, ...server.env }, encoding: "utf8", windowsHide: true,
            input: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) + "\n",
          });
          return [name, JSON.parse(list).result.tools.map((tool: { name: string }) => tool.name)];
        });
        const { threadId, system, text, approval, readOnly } = input;
        appendFileSync(join(dir, "single.ndjson"), JSON.stringify({
          threadId, system, text, approval, readOnly, tools, access: adapter.access?.(input),
        }) + "\n");
      }
      return send(input);
    };
  }
  attach.call(this, instances);
};
