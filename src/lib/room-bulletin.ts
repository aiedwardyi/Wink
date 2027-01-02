// Unlike a bot name, an emptied bulletin is a real edit - clearing the
// instructions has to commit.

import { saveField } from "../../shared/saved-field";
import type { TypedKey } from "./drafts";

export const BULLETIN_LIMIT = 12_000;

export function nextBulletin(current: string, draft: string): string | null {
  return draft === current ? null : draft;
}

// A sent draft stays here until the PC confirms it saved, so a refusal after Details closed keeps the text.
const heldKey = (groupId: string): TypedKey => `omb-room-bulletin-draft:${groupId}`;

export function heldBulletin(groupId: string, saved: string): string | null {
  try {
    const held = localStorage.getItem(heldKey(groupId));
    return held === saved ? null : held;
  } catch {
    return null; // private mode - nothing held
  }
}

/** The PC saved `draft`: a hold of that same text is done; a newer one stays. */
export function bulletinSaved(groupId: string, draft: string): void {
  try {
    const key = heldKey(groupId);
    saveField(() => localStorage.getItem(key), draft).settle(() => localStorage.removeItem(key));
  } catch {
    /* private mode - nothing held */
  }
}

export function holdBulletin(groupId: string, draft: string | null): void {
  try {
    if (draft === null) localStorage.removeItem(heldKey(groupId));
    else localStorage.setItem(heldKey(groupId), draft);
  } catch {
    /* quota / private mode - the draft still lives while Details is open */
  }
}
