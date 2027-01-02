import type { QueuedEdit } from "./bot-patch-queue";

type Save = "saving" | number;
const saves = new Map<string, Save>();
const listeners = new Map<string, Set<() => void>>();

export function descriptionSaveStatus(botId: string): Save | null {
  return saves.get(botId) ?? null;
}

export function watchDescriptionSaveStatus(botId: string, changed: () => void): () => void {
  const views = listeners.get(botId) ?? new Set();
  listeners.set(botId, views);
  views.add(changed);
  return () => {
    views.delete(changed);
    if (views.size === 0) listeners.delete(botId);
  };
}

// a bot's instructions are its description, a room's its bulletin
const hasInstructions = (edit: QueuedEdit) => Object.hasOwn(edit, "description") || Object.hasOwn(edit, "bulletin");

export function setDescriptionSaveStatus(botId: string, patch: QueuedEdit, status: "saving" | "saved" | "idle", pending: QueuedEdit = {}): void {
  if (!hasInstructions(patch) || hasInstructions(pending)) return;
  setSaveStatus(botId, status);
}

export function setSaveStatus(id: string, status: "saving" | "saved" | "idle"): void {
  if (status === "idle") saves.delete(id);
  else saves.set(id, status === "saved" ? Date.now() : status);
  for (const view of listeners.get(id) ?? []) view();
}
