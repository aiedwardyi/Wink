import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const trace = method => appendFileSync(join(process.env.HOME, "fixture.ndjson"),
  JSON.stringify({ pid: process.pid, method }) + "\n");
const write = data => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...data }) + "\n");
const models = { currentModelId: "scripted", availableModels: [{ modelId: "scripted", name: "Scripted" }] };
const lines = createInterface({ input: process.stdin });
let pending;
lines.on("line", line => {
  const { id, method, params } = JSON.parse(line);
  const reply = result => write({ id, result });
  trace(method);
  switch (method) {
    case "initialize":
      return reply({ protocolVersion: 1, agentCapabilities: { loadSession: true },
        agentInfo: { name: "trial", version: "1" }, authMethods: [] });
    case "session/new":
      return reply({ sessionId: randomUUID(), models });
    case "session/load":
      return reply({ models });
    case "session/prompt": {
      const body = params.prompt.filter(item => item.type === "text").map(item => item.text).join("\n");
      const hold = body.includes("trial-park") && !body.includes("trial-continue");
      const update = { sessionUpdate: "agent_message_chunk", content: { type: "text", text: hold ? "pending" : "ACP reply" } };
      write({ method: "session/update", params: { sessionId: params.sessionId, update } });
      if (hold) pending = reply;
      else if (body.includes("trial-continue visibly")) setTimeout(() => reply({ stopReason: "end_turn" }), 3000);
      else reply({ stopReason: "end_turn" });
      return;
    }
    case "session/cancel":
      pending?.({ stopReason: "cancelled" });
      pending = undefined;
      return;
    default:
      if (id !== undefined) reply({});
  }
});
lines.on("close", () => trace("exit"));
