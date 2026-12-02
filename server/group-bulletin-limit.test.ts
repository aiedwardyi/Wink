import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { createGroupRoutes } from "./group-routes.ts";
import { Store, type GroupRecord } from "./store.ts";

let store: Store;
let group: GroupRecord;

beforeEach(() => {
  store = new Store(() => ({ instanceId: "fake", model: "m" }));
  group = store.createGroup("Launch", [store.createBot().id]);
});

async function patch(body: object) {
  const routes = createGroupRoutes({
    store,
    groupIsWorking: () => false,
    publicGroupState: (value: GroupRecord) => value,
    checkedGroupResponder: (value: unknown) => value,
    checkedMemberIds: (value: string[]) => ({ ok: true, memberIds: value }),
  } as unknown as Parameters<typeof createGroupRoutes>[0]);
  const res = { writeHead: vi.fn(), end: vi.fn() };
  await routes.patch(Readable.from([JSON.stringify(body)]) as unknown as IncomingMessage, res as unknown as ServerResponse, ["", group.id] as RegExpMatchArray);
  return { status: res.writeHead.mock.calls[0][0] as number, body: JSON.parse(res.end.mock.calls[0][0]) };
}

describe("group instructions over the limit", () => {
  it("refuses in plain words a person can act on", async () => {
    const refused = await patch({ bulletin: "a".repeat(12_001) });
    expect(refused.status).toBe(400);
    expect(refused.body.error).toBe("Group instructions must be 12,000 characters or fewer.");
  });
});
