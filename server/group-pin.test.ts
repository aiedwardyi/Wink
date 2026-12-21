import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";

import { createBotRoutes } from "./bot-routes.ts";
import { createGroupRoutes } from "./group-routes.ts";
import { Store, type GroupRecord } from "./store.ts";

function setup() {
  const store = new Store(() => ({ instanceId: "fake", model: "m" }));
  const bot = store.createBot();
  const group = store.createGroup("Team", [bot.id]);
  const routes = createGroupRoutes({ store, groupIsWorking: () => false, publicGroupState: (value: GroupRecord) => value } as unknown as Parameters<typeof createGroupRoutes>[0]);
  const deps: Partial<Parameters<typeof createBotRoutes>[0]> = { store, wireBot: (record) => ({ ...record }) };
  // SAFETY: pin and section edits only use the store and the response serializer.
  const bots = createBotRoutes(deps as Parameters<typeof createBotRoutes>[0]);
  const patch = async (body: unknown, kind: "bot" | "group" = "group") => {
    const req = Readable.from([JSON.stringify(body)]) as unknown as IncomingMessage;
    const res = { writeHead: vi.fn(), end: vi.fn() };
    const route = kind === "bot" ? bots : routes;
    await route.patch(req, res as unknown as ServerResponse, ["", kind === "bot" ? bot.id : group.id] as RegExpMatchArray);
    return { status: res.writeHead.mock.calls[0][0], body: JSON.parse(res.end.mock.calls[0][0]) };
  };
  const reload = () => new Store(() => ({ instanceId: "fake", model: "m" })).group(group.id);
  return { bot, group, patch, reload };
}

describe("group pin", () => {
  it.each(["bot", "group"] as const)("saves the section and unpin together for a %s", async (kind) => {
    const fixture = setup();
    await fixture.patch({ section: "Work", pinned: true }, kind);
    expect(fixture[kind]).toMatchObject({ section: "Work", pinned: true });
    const move = { section: "Field", pinned: false };
    const { status, body } = await fixture.patch(move, kind);
    expect(status).toBe(200);
    expect(body[kind]).toMatchObject(move);
    const saved = new Store(() => ({ instanceId: "fake", model: "m" }));
    expect(saved[kind](fixture[kind].id)).toMatchObject(move);
  });

  it("persists a pin through a new Store", async () => {
    const { patch, reload } = setup();
    const { status, body } = await patch({ pinned: true });
    expect(status).toBe(200);
    expect(body.group).toMatchObject({ pinned: true });
    expect(reload()).toMatchObject({ pinned: true });
  });

  it("persists and returns explicit false when unpinned", async () => {
    const { patch, reload } = setup();
    await patch({ pinned: true });
    const { status, body } = await patch({ pinned: false });
    expect(status).toBe(200);
    expect(body.group).toMatchObject({ pinned: false });
    expect(reload()).toMatchObject({ pinned: false });
  });

  it("rejects a nonboolean pin without changing the record", async () => {
    const { group, patch, reload } = setup();
    await patch({ pinned: true });
    const before = structuredClone(group);
    const { status, body } = await patch({ pinned: "yes" });
    expect(status).toBe(400);
    expect(body).toEqual({ error: "pinned must be a boolean" });
    expect(group).toEqual(before);
    expect(reload()).toEqual(before);
  });
});
