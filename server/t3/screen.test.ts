import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, it, vi } from "vitest";
import { createApp } from "./app.mjs";

const boot = vi.hoisted(() => vi.fn(async () => ({ close() {} })));
vi.mock("./tools.mjs", () => ({ openTools: async () => ({ close() {} }) }));
vi.mock("./host.mjs", () => ({ startHost: boot }));
vi.mock("./chat.mjs", () => ({
  createChat: async () => ({
    screen: async () => ({ t3ThreadId: "native", projectId: "project" }),
    snapshot: () => ({ bots: [{}] }), close() {},
  }),
}));

async function request(id: string, owner?: string) {
  boot.mockClear();
  const app = createApp({
    lookup: (key: string) => key === "bot" ? { id: key, threadId: "wink", cwd: "work" } : undefined,
    restoreAccounts: async () => {},
  } as any);
  const server = createServer((req, res) => app.handle(req, res, new URL(req.url!, "http://localhost"), owner));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    const result = await fetch(url + "/api/t3/screen?botId=" + id);
    return { status: result.status, body: await result.json() };
  } finally {
    server.close();
    await app.close();
  }
}

it("opens the assigned native thread on the current Wink origin", async () => {
  expect(await request("bot", "desktop")).toEqual({
    status: 200, body: { url: "/api/t3/screen/bot/native/", threadId: "native" },
  });
  expect(boot).toHaveBeenCalledOnce();
});

it("refuses non-owners before opening a chat", async () => {
  expect((await request("bot")).status).toBe(403);
  expect(boot).not.toHaveBeenCalled();
});

it("refuses unknown bots before starting the engine", async () => {
  expect((await request("missing", "desktop")).status).toBe(404);
  expect(boot).not.toHaveBeenCalled();
});
