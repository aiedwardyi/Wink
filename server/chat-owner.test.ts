import { describe, expect, it } from "vitest";

import { ChatOwners, threadBusyOn } from "./chat-owner.ts";

function rig(busy: Record<string, boolean>, refused: string[] = []) {
  const retired: string[] = [];
  const instance = (id: string) => ({ adapter: { hasSession: () => false, hasBackgroundWork: () => Boolean(busy[id]) } } as never);
  const owners = new ChatOwners({ instance, canTake: (id) => !refused.includes(id), retire: (id, threadId) => retired.push(id + ":" + threadId) });
  return { owners, retired, busy };
}

describe("ChatOwners", () => {
  it("keeps a chat on the account still running its job, then moves it when the job ends", () => {
    const { owners, retired, busy } = rig({ old: true });
    expect(owners.pick("t", "main", "old")).toBe("old");
    owners.claim("t", "old", "old");
    expect(retired).toEqual([]);
    busy.old = false;
    expect(owners.pick("t", "main", "old")).toBe("main");
    owners.claim("t", "main", "old");
    expect(retired).toEqual(["old:t"]);
    expect(owners.owns("t", "old")).toBe(false);
    expect(owners.owns("t", "main")).toBe(true);
  });

  it("moves at once when the old account can't take the turn, and retires it", () => {
    const { owners, retired } = rig({ old: true }, ["old"]);
    expect(owners.pick("t", "main", "old")).toBe("main");
    owners.claim("t", "main", "old");
    expect(retired).toEqual(["old:t"]);
  });

  it("moves an idle chat at once and leaves other chats alone", () => {
    const { owners, retired } = rig({});
    expect(owners.pick("t", "main", "old")).toBe("main");
    owners.claim("t", "main", "old");
    owners.claim("u", "old", "old");
    expect(retired).toEqual(["old:t"]);
    expect(owners.owns("u", "old")).toBe(true);
  });

  it("owns every instance of a chat no turn has claimed", () => {
    expect(rig({}).owners.owns("t", "anything")).toBe(true);
  });

  it("says a hold once until the chat moves", () => {
    const { owners } = rig({ old: true });
    expect(owners.firstHold("t")).toBe(true);
    expect(owners.firstHold("t")).toBe(false);
    owners.claim("t", "old");
    owners.claim("t", "main");
    expect(owners.firstHold("t")).toBe(true);
  });

  it("reads a running turn or background work as busy", () => {
    const adapter = (session: boolean, work: boolean) => ({ adapter: { hasSession: () => session, hasBackgroundWork: () => work } } as never);
    expect(threadBusyOn(adapter(true, false), "t")).toBe(true);
    expect(threadBusyOn(adapter(false, true), "t")).toBe(true);
    expect(threadBusyOn(adapter(false, false), "t")).toBe(false);
    expect(threadBusyOn(undefined, "t")).toBe(false);
  });

  it("picks in well under 2 ms", () => {
    const { owners } = rig({ old: true });
    const start = performance.now();
    for (let i = 0; i < 10_000; i++) {
      owners.pick("t" + i, "main", "old");
      owners.claim("t" + i, "old", "old");
    }
    expect((performance.now() - start) / 10_000).toBeLessThan(0.05);
  });
});
