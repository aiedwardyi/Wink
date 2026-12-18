import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EventBus } from "../harness/bus.ts";

const dir = process.env.SINGLE_TURN_DIR!;
const attach = EventBus.prototype.attach;
const seen = new WeakSet();
EventBus.prototype.attach = function (instances) {
  for (const { adapter, driverKind, instanceId } of instances) {
    if (seen.has(adapter)) continue;
    seen.add(adapter);
    const send = adapter.sendTurn.bind(adapter);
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
      // hold:guard-<name> asks to delete outside and inside the turn's folder; ask:<botId>:<name> and delegate:<botId>:<name> pass a probe to a peer
      const guard = input.text.match(/hold:guard-(\w+)/)?.[1];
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
        this.publish({ ...asked("in"), action: "command\nrm guard-keep.txt" });
        this.publish({ ...asked("helper"), action: out, background: true, unattended: !input.attended });
        const env = (input.integrations?.agents && "env" in input.integrations.agents ? input.integrations.agents.env : undefined) ?? {};
        for (const [, route, botId, name] of input.text.matchAll(/\b(ask|delegate):([\w-]+):(\w+)/g)) {
          void fetch(`${env.OMB_HARNESS_URL}/api/internal/${route}-bot`, {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${env.OMB_COMMS_TOKEN}` },
            body: JSON.stringify({ fromBotId: env.OMB_BOT_ID, fromThreadId: env.OMB_THREAD_ID, toBotId: botId, message: `hold:guard-${name}`, depth: Number(env.OMB_TURN_DEPTH ?? 0) }),
          }).catch(() => {});
        }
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
