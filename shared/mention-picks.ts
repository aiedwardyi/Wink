import { typedPositions } from "./room-routing.ts";

// An explicit pick follows one occurrence, even when another tag spells the same name.
export type MentionPick = { id: string; at: number | null; name?: string; guess?: true };
type Member = { id: string; name: string };

export function unchangedEnds(before: string, after: string, caret = after.length): [start: number, end: number] {
  let end = before.endsWith(after.slice(caret)) ? after.length - caret : 0;
  let start = 0;
  while (start < Math.min(before.length, after.length) - end && before[start] === after[start]) start++;
  while (end < Math.min(before.length, after.length) - start && before[before.length - 1 - end] === after[after.length - 1 - end]) end++;
  return [start, end];
}

export function moveMentionPicks(picks: readonly MentionPick[], before: string, after: string, members: readonly Member[], caret?: number): MentionPick[] {
  const [start, end] = unchangedEnds(before, after, caret);
  const taken = new Set(picks.map((pick) => pick.at));
  const wrapped = before ? after.indexOf(before) : -1;
  const kept: MentionPick[] = [];
  for (const pick of picks) {
    const name = pick.name ?? members.find((member) => member.id === pick.id)?.name.trim();
    if (!name) {
      if (pick.at !== null && wrapped >= 0) kept.push({ ...pick, at: pick.at + wrapped });
      continue;
    }
    const fits = (line: string, at: number) => line[at] === "@" && line.slice(at + 1, at + 1 + name.length).toLowerCase() === name.toLowerCase()
      && !/[a-z0-9]/i.test(line[at + 1 + name.length] ?? "");
    const old = pick.at ?? [...before.matchAll(/@/g)].find(({ index }) => !taken.has(index) && fits(before, index))?.index;
    if (old === undefined) continue;
    taken.add(old);
    let at = old + name.length + 1 <= start ? old : old >= before.length - end ? old + after.length - before.length
      : wrapped >= 0 ? old + wrapped : -1;
    if (at === -1 && fits(before, old)) {
      // A waiting edit arrives all at once, including changes on both sides of a tag.
      const matches = (line: string) => [...line.matchAll(/@/g)].flatMap(({ index }) => fits(line, index) ? [index] : []);
      const from = matches(before);
      const to = matches(after);
      if (from.length === to.length) at = to[from.indexOf(old)] ?? -1;
      else if (from.length === 1 && to.length > 1) {
        const context = to.map((index) => ({ index, length: unchangedEnds(before.slice(old), after.slice(index))[0] }));
        context.sort((a, b) => b.length - a.length);
        if (context[0]!.length > context[1]!.length) at = context[0]!.index;
      }
      if (at !== -1 && before.slice(old, old + name.length + 1) !== after.slice(at, at + name.length + 1)) continue;
    }
    if (fits(after, at)) kept.push({ ...pick, at, name, ...(pick.at === null ? { guess: true } : {}) });
  }
  return kept;
}

// The ordinal of @ survives trimming and the attachment tags added on send.
export function mentionPositions(picks: readonly MentionPick[], text: string): number[] | undefined {
  if (!picks.length || picks.some((pick) => pick.at === null)) return;
  const offsets = new Map([...typedPositions(text).matchAll(/@/g)].map(({ index }, ordinal) => [index, ordinal]));
  const positions = picks.map((pick) => offsets.get(pick.at!) ?? -1);
  return positions.includes(-1) ? undefined : positions;
}

export function placedMentions(text: string, ids: readonly string[], positions?: readonly number[]): MentionPick[] {
  const offsets = positions && [...typedPositions(text).matchAll(/@/g)].map(({ index }) => index);
  return ids.map((id, i) => ({ id, at: offsets?.[positions![i]!] ?? null }));
}

export function mentionPlaces(value: unknown, ids?: readonly string[]): number[] | undefined {
  return ids?.length && Array.isArray(value) && value.length === ids.length && value.every((n) => Number.isSafeInteger(n) && n >= 0)
    && new Set(value).size === ids.length ? value : undefined;
}
