// Unlike a bot name, an emptied bulletin is a real edit - clearing the
// instructions has to commit.

export const BULLETIN_LIMIT = 12_000;

export function nextBulletin(current: string, draft: string): string | null {
  return draft === current ? null : draft;
}

// A sent draft stays here until the group shows it saved, so a refusal after Details closed keeps the text.
const heldKey = (groupId: string) => `omb-room-bulletin-draft:${groupId}`;

export function heldBulletin(groupId: string, saved: string): string | null {
  try {
    const held = localStorage.getItem(heldKey(groupId));
    if (held !== saved) return held;
    localStorage.removeItem(heldKey(groupId));
  } catch {
    /* private mode - nothing held */
  }
  return null;
}

export function holdBulletin(groupId: string, draft: string | null): void {
  try {
    if (draft === null) localStorage.removeItem(heldKey(groupId));
    else localStorage.setItem(heldKey(groupId), draft);
  } catch {
    /* quota / private mode - the draft still lives while Details is open */
  }
}
