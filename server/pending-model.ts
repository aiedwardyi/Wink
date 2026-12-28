// A model picked mid-reply waits for the turn to end: stop, approvals and
// steers must keep reaching the engine that is running it.
import type { ModelSelection } from "./contracts.ts";
import { sameModelSelection } from "../shared/model-selection.ts";

export interface PendingModelBot {
  modelSelection: ModelSelection;
  modelPickId?: string;
  pendingModelSelection?: ModelSelection;
  pendingModelPickId?: string;
  usageMove?: { shared: ModelSelection; pickPending?: boolean; recovery?: { threadId: string; selection: ModelSelection } };
  busy?: boolean;
}

export function sharedModelSelection(bot: PendingModelBot) {
  return bot.usageMove?.shared ?? bot.modelSelection;
}

export function usageMovePatch(bot: PendingModelBot, modelSelection: ModelSelection, threadId?: string) {
  const recovery = threadId && modelSelection.mode === "automatic" && { threadId, selection: modelSelection };
  return { modelSelection, usageMove: { shared: sharedModelSelection(bot), ...(recovery && { recovery }) } };
}

export function automaticContinuity(bot: PendingModelBot, threadId: string, instanceId?: string, model?: string) {
  const recovery = bot.usageMove?.recovery;
  return recovery && recovery.threadId === threadId && recovery.selection.instanceId !== instanceId
    ? recovery.selection : { instanceId, model };
}

// UUIDv7 keeps the time of the pick through a held turn, a restart or a failed write.
const newPickId = () => Date.now().toString(16).padStart(12, "0") + "7" + crypto.randomUUID().replaceAll("-", "").slice(13);

export function modelPickTime(id: unknown): number | undefined {
  return typeof id === "string" && /^[a-f0-9]{12}7[a-f0-9]{3}[89ab][a-f0-9]{15}$/.test(id) ? parseInt(id.slice(0, 12), 16) : undefined;
}

/** Bot fields a model pick writes: busy holds it, idle applies it. */
export function modelPickPatch(
  bot: PendingModelBot,
  selection: ModelSelection,
  busy = bot.busy,
): Partial<PendingModelBot> {
  const modelPickId = newPickId();
  if (busy && !sameModelSelection(bot.modelSelection, selection)) {
    return { pendingModelSelection: selection, pendingModelPickId: modelPickId };
  }
  return {
    ...(!busy && { modelSelection: selection }), modelPickId,
    pendingModelSelection: undefined, pendingModelPickId: undefined, usageMove: undefined,
  };
}

/** Moves a held pick onto an idle bot; true when it did. */
export function applyPendingModel(bot: PendingModelBot): boolean {
  if (bot.busy || !bot.pendingModelSelection) return false;
  bot.modelSelection = bot.pendingModelSelection;
  delete bot.pendingModelSelection;
  // A queued send also holds a selection, just to restore it after that turn.
  if (bot.pendingModelPickId || bot.usageMove?.pickPending) {
    bot.modelPickId = bot.pendingModelPickId ?? newPickId();
    delete bot.pendingModelPickId;
    delete bot.usageMove;
  }
  return true;
}

/** A held engine or model pick: the turn running now is not the one the chip shows. Effort alone is no switch. */
export function switchHeld(bot: Pick<PendingModelBot, "modelSelection" | "pendingModelSelection">): boolean {
  const next = bot.pendingModelSelection;
  if (!next) return false;
  const running = bot.modelSelection;
  return next.instanceId !== running.instanceId || next.model !== running.model || (next.mode ?? "pinned") !== (running.mode ?? "pinned");
}
