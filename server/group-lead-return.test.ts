import { describe, expect, it } from "vitest";

import { Store } from "./store.ts";

describe("removing the bot that answers", () => {
  const setup = () => {
    const store = new Store(() => ({ instanceId: "fake", model: "m" }));
    const [atlas, mira] = [store.createBot(), store.createBot()];
    const group = store.createGroup("Pair", [atlas.id, mira.id]);
    store.patchGroup(group.id, { defaultResponder: { kind: "member", botId: atlas.id } });
    return { store, atlas, mira, group };
  };

  it("hands the job over, and gives it back when the bot is added again", () => {
    const { store, atlas, mira, group } = setup();
    store.patchGroup(group.id, { memberIds: [mira.id] });
    expect(store.group(group.id)!.defaultResponder).toEqual({ kind: "member", botId: mira.id });
    store.patchGroup(group.id, { memberIds: [mira.id, atlas.id] });
    expect(store.group(group.id)!.defaultResponder).toEqual({ kind: "member", botId: atlas.id });
  });

  it("forgets a removed lead when the group is deleted", () => {
    const { store, mira, group } = setup();
    store.patchGroup(group.id, { memberIds: [mira.id] });
    expect((store as unknown as { removedLeads: Map<string, unknown> }).removedLeads.has(group.id)).toBe(true);
    store.deleteGroup(group.id);
    expect((store as unknown as { removedLeads: Map<string, unknown> }).removedLeads.size).toBe(0);
  });

  it("keeps a responder someone picked after the removal", () => {
    const { store, atlas, mira, group } = setup();
    store.patchGroup(group.id, { memberIds: [mira.id] });
    store.patchGroup(group.id, { defaultResponder: { kind: "everyone" } });
    store.patchGroup(group.id, { memberIds: [mira.id, atlas.id] });
    expect(store.group(group.id)!.defaultResponder).toEqual({ kind: "everyone" });
  });
});
