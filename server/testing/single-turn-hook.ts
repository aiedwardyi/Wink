import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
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
