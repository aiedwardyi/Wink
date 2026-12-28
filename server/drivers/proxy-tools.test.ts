import { readFileSync } from "node:fs";
import { afterAll, expect, it, vi } from "vitest";

vi.hoisted(() => {
  vi.stubEnv("OMB_TOOL_ROLE", "owner");
  vi.stubEnv("OMB_TERMINAL_URL", "http://127.0.0.1:8799");
  vi.stubEnv("OMB_TERMINAL_TOKEN", "fixture-token");
  vi.stubEnv("OMB_BOT_ID", "fixture-bot");
});

import { handle as web } from "./dweb-proxy.ts";
import { handle as phone } from "./phone-proxy.ts";
import { handle as terminal } from "./terminal-proxy.ts";

const { reply } = JSON.parse(readFileSync(new URL("../../test/fixtures/recorded/claude/team-report-mcp.json", import.meta.url), "utf8"));

afterAll(() => { vi.unstubAllEnvs(); });

async function rpc(handle: (message: Record<string, unknown>) => Promise<unknown>, frame: Record<string, unknown>) {
  const write = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  try {
    await handle(frame);
    expect(write).toHaveBeenCalledTimes(1);
    const response = JSON.parse(String(write.mock.calls[0]![0]));
    expect(response).toMatchObject({ jsonrpc: "2.0", id: frame.id });
    return response;
  } finally {
    write.mockRestore();
  }
}

it.each([
  ["dweb-proxy", web, "dweb_status"],
  ["openmausbot-phone", phone, "status"],
  ["orbit-terminal", terminal, "terminal_read"],
] as const)("answers the recorded handshake and lists only %s tools", async (name, handle, tool) => {
  const init = await rpc(handle, reply.initialize);
  expect(init.result).toMatchObject({ protocolVersion: reply.initialize.params.protocolVersion, serverInfo: { name } });
  const list = await rpc(handle, reply.list);
  const names = list.result.tools.map((item: { name: string }) => item.name);
  expect(names).toContain(tool);
  expect(names).not.toContain(reply.call.params.name);
  expect((await rpc(handle, reply.call)).error).toEqual({ code: -32602, message: `Unknown tool: ${reply.call.params.name}` });
});
