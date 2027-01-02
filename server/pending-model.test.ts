import { describe, expect, it } from "vitest";

import type { ModelSelection } from "./contracts.ts";
import { applyPendingModel, modelPickPatch, sharedModelSelection, usageMovePatch, type PendingModelBot } from "./pending-model.ts";

const running: ModelSelection = { instanceId: "claude", model: "claude-opus-5-5", mode: "pinned", effort: "high" };
const next: ModelSelection = { instanceId: "codex", model: "gpt-6-sol", mode: "pinned" };

describe("pending model", () => {
  it("keeps the original pick through successive usage moves until a local pick", () => {
    const bot = usageMovePatch({ modelSelection: running }, next);
    const moved = usageMovePatch(bot, { ...next, model: "other" });
    expect(sharedModelSelection(moved)).toEqual(running);
    Object.assign(moved, modelPickPatch(moved, next));
    expect(sharedModelSelection(moved)).toEqual(next);
  });

  it("publishes a held pick when applied and keeps a queued send's return local", () => {
    const bot: PendingModelBot = usageMovePatch({ modelSelection: running }, next);
    Object.assign(bot, { modelSelection: running, pendingModelSelection: next });
    expect(applyPendingModel(bot)).toBe(true);
    expect(sharedModelSelection(bot)).toEqual(running);
    const pick = { ...next, model: "other" };
    Object.assign(bot, modelPickPatch(bot, pick, true));
    expect(sharedModelSelection(bot)).toEqual(running);
    expect(bot.modelPickId).toBeUndefined();
    expect(applyPendingModel(bot)).toBe(true);
    expect(sharedModelSelection(bot)).toEqual(pick);
    expect(bot.modelPickId).toEqual(expect.any(String));
  });

  it("holds a pick made while busy and keeps the running selection", () => {
    const bot: PendingModelBot = { modelSelection: running, busy: true };
    expect(modelPickPatch(bot, next)).toEqual({ pendingModelSelection: next, pendingModelPickId: expect.any(String) });
  });

  it("clears the held pick when the running selection is chosen again", () => {
    const bot: PendingModelBot = { modelSelection: running, pendingModelSelection: next, busy: true };
    const patch = modelPickPatch(bot, { ...running, mode: undefined });
    expect(patch).toEqual({ pendingModelSelection: undefined, modelPickId: expect.any(String) });
    expect(patch).not.toHaveProperty("modelSelection");
  });

  it("applies a pick on an idle bot at once and drops any held one", () => {
    const bot: PendingModelBot = { modelSelection: running, pendingModelSelection: next, busy: false };
    expect(modelPickPatch(bot, next)).toEqual({ modelSelection: next, pendingModelSelection: undefined, modelPickId: expect.any(String) });
  });

  it("applies the held pick when the turn ends", () => {
    const bot: PendingModelBot = { modelSelection: running, pendingModelSelection: next, busy: true };
    expect(applyPendingModel(bot)).toBe(false);
    expect(bot.modelSelection).toBe(running);
    bot.busy = false;
    expect(applyPendingModel(bot)).toBe(true);
    expect(bot).toEqual({ modelSelection: next, busy: false });
    expect(applyPendingModel(bot)).toBe(false);
  });
});
