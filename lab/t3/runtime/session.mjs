import { failedCall } from "./refusal.mjs";

// The same local MCP handshake as the upstream thread CLI.
export async function session({ origin, token }) {
  const url = origin + "/mcp";
  const headers = {
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
    authorization: "Bearer " + token,
  };
  let sequence = 0;

  async function request(method, params) {
    const id = params && String(++sequence);
    const response = await fetch(url, {
      headers, method: "POST", redirect: "error", signal: AbortSignal.timeout(15000),
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    });
    const sessionId = response.headers.get("mcp-session-id");
    if (sessionId) headers["mcp-session-id"] = sessionId;
    const body = await response.text();
    if (!response.ok) throw Object.assign(new Error("T3 " + method + " HTTP " + response.status), { status: response.status });
    if (!id) return;
    const packets = response.headers.get("content-type")?.includes("text/event-stream")
      ? body.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => JSON.parse(line.slice(5)))
      : [JSON.parse(body)];
    const packet = packets.find(entry => entry.id === id);
    if (packet?.error || !packet?.result) throw new Error(packet?.error?.message || "Missing MCP response");
    return packet.result;
  }

  async function call(name, args) {
    const result = await request("tools/call", { name, arguments: args });
    if (result.isError || !result.structuredContent) {
      throw failedCall(name, result.content?.[0]?.text);
    }
    return result.structuredContent;
  }

  async function close() {
    if (!headers["mcp-session-id"]) return;
    const response = await fetch(url, {
      method: "DELETE", headers, redirect: "error", signal: AbortSignal.timeout(3000),
    });
    await response.body?.cancel();
  }

  try {
    const init = await request("initialize", {
      protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "wink-trial", version: "1" },
    });
    headers["mcp-protocol-version"] = init.protocolVersion;
    await request("notifications/initialized");
    return { call, close };
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
}
