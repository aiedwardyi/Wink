import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { expect, it, vi } from "vitest";
import { z } from "zod";

import { callTool } from "../drivers/terminal-proxy.ts";
import { GuestClient } from "./guest-client.ts";

vi.mock("./joined.ts", async importOriginal => ({
  ...await importOriginal<typeof import("./joined.ts")>(),
  joinedKey: () => ({ relayHost: "fixture", key: "fixture" }),
}));

// The previous host accepts only these reservation fields.
const helperId = z.string().regex(/^[\w-]{1,128}$/);
const host347 = z.object({
  botId: helperId, jobId: helperId, pc: z.string().min(1).max(80), after: helperId.optional(),
}).strict();

it("keeps a Windows guest's automatic group helper registered with a 1.0.347 host", async () => {
  const run = "11111111-2222-4333-8444-555555555555";
  const input = { label: "BUILD | Claude | high", command: "claude go" };
  const opens: unknown[] = [];
  const requests: { jobId: string; botId: string; pc: string; nick?: string }[] = [];
  const guestClient = {
    helperRows: () => [],
    helperPost: GuestClient.prototype.helperPost,
    helperSeat: () => ({ room: { roomId: "studio" }, own: { id: "team-alpha" } }),
    call: async (_host: string, _method: string, _path: string, _key: string, body: string) => {
      const { helper } = JSON.parse(body);
      requests.push(helper);
      return host347.safeParse(helper).success ? { ok: true, value: { run } } : { ok: false, status: 400 };
    },
  };
  // Exercise the actual guest forwarding branch without starting index.ts or using the network.
  const source = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
  const begin = source.indexOf('if (method === "POST" && path === "/api/internal/helper-jobs")');
  const end = source.indexOf("const roomId = group.hosted.roomId;", begin);
  const route = new Function("z", "guestClient", "readBody", "json", "commsCallers", "store", "roomReplies",
    "readOnlyRoomTurn", "deviceDisplayName", "deviceName", "osHostname", "rememberHelperOrigin",
    "return " + stripTypeScriptTypes(`(async function(req, res, method, path) { ${source.slice(begin, end)} } })`))(
    z, guestClient, (req: { body: string }) => JSON.parse(req.body),
    (_res: unknown, status: number, value: unknown) => Response.json(value, { status }),
    { resolve: () => ({ botId: "alpha", threadId: "guest" }) },
    { bot: () => ({}), groupByThread: () => undefined }, { room: () => "guest" }, () => false,
    () => "Laptop", "Laptop", () => "Laptop", vi.fn(),
  );
  const fetcher: typeof fetch = async (url, init) => {
    if (String(url).endsWith("/helper-jobs")) return route(init, {}, "POST", "/api/internal/helper-jobs");
    if (String(url).endsWith("/open")) {
      opens.push(JSON.parse(String(init?.body)));
      return Response.json({ sessionId: "pane", generation: 1 });
    }
    return Response.json({});
  };
  const answer = await callTool("terminal_spawn", fetcher, {
    platform: "win32", sharedRoom: true, requestId: 42, host: "http://bridge", token: "grant",
    botId: "alpha", harness: "http://fixture", commsToken: "scoped",
  }, input);
  expect(answer.isError).toBeUndefined();
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({ pc: "Laptop", botId: "team-alpha" });
  expect(host347.safeParse({ pc: "Laptop", botId: "team-alpha", jobId: requests[0]!.jobId }).success).toBe(true);
  expect.soft(requests.some(body => host347.safeParse(body).success), JSON.stringify(requests)).toBe(true);
  expect(opens).toEqual([{ ...input, helperRun: run }]);
});
