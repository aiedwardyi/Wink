import { expect, it, vi } from "vitest";

const boot = vi.fn(() => ({
  chat: { screen: async () => ({ t3ThreadId: "native", projectId: "project" }) },
  run: <T>(job: () => Promise<T>) => job(),
}));
const lookup = (key: string) => key === "bot" ? { id: key, threadId: "wink", cwd: "work" } : undefined;

async function request(id: string, owner?: string, opened?: ReturnType<typeof boot>, chatId = "wink") {
  boot.mockClear();
  if (opened) boot.mockReturnValueOnce(opened);
  const response = { setHeader() {}, writeHead: vi.fn(), end: vi.fn() };
  const { screenRoute } = await vi.importActual<{
    screenRoute(req: { method: string }, res: typeof response, url: URL, owner: string | undefined,
      find: typeof lookup, open: typeof boot): Promise<void>;
  }>("./screen.mjs");
  await screenRoute({ method: "GET" }, response, new URL("http://localhost/api/t3/screen?chatId=" + chatId + "&botId=" + id), owner, lookup, boot);
  return { status: response.writeHead.mock.calls[0][0], body: JSON.parse(response.end.mock.calls[0][0]) };
}

it("opens the assigned native thread on the current Wink origin", async () => {
  expect(await request("bot", "desktop")).toEqual({
    status: 200, body: { url: "/api/t3/screen/bot/native/", threadId: "native" },
  });
  expect(boot).toHaveBeenCalledOnce();
});

it("has a missing engine checked again before it opens the chat, without holding the chat's queue", async () => {
  const order: string[] = [];
  const chat = {
    async recheck() { order.push("check"); },
    async screen() { order.push("open"); return { t3ThreadId: "native", projectId: "project" }; },
  };
  const { body } = await request("bot&recheck=1", "desktop", {
    chat, run: job => { order.push("queue"); return job(); },
  });
  expect(body.threadId).toBe("native");
  expect(order).toEqual(["check", "queue", "open"]);
  await expect(request("bot&recheck=2", "desktop")).rejects.toMatchObject({ status: 404 });
});

it("refuses non-owners before opening a chat", async () => {
  await expect(request("bot")).rejects.toMatchObject({ status: 403 });
  expect(boot).not.toHaveBeenCalled();
});

it("refuses a window that still shows the bot's earlier task before opening a chat", async () => {
  await expect(request("bot", "desktop", undefined, "earlier")).rejects.toMatchObject({ status: 409 });
  expect(boot).not.toHaveBeenCalled();
});

it("refuses unknown bots before starting the engine", async () => {
  await expect(request("missing", "desktop")).rejects.toMatchObject({ status: 404 });
  expect(boot).not.toHaveBeenCalled();
});
