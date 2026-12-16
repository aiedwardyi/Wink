export type PasteSpan = [number, number];

export function editBounds(before: string, after: string, caret = after.length): PasteSpan {
  const limit = Math.min(before.length, after.length);
  const oldCaret = caret - after.length + before.length;
  const at = Math.min(caret, oldCaret);
  if (at >= 0 && before.slice(oldCaret) === after.slice(caret) && before.slice(0, at) === after.slice(0, at)) {
    return [at, oldCaret];
  }
  let start = 0;
  while (start < limit && start < caret && before[start] === after[start]) start++;
  let suffix = 0;
  while (suffix < limit - start && before[before.length - 1 - suffix] === after[after.length - 1 - suffix]) suffix++;
  return [start, before.length - suffix];
}

export function movePastes(spans: PasteSpan[], [start, end]: PasteSpan, delta: number, pasted = false): PasteSpan[] {
  const next: PasteSpan[] = [];
  function add(from: number, to: number) {
    if (to <= from) return;
    const last = next.at(-1);
    if (last && last[1] >= from) last[1] = Math.max(last[1], to);
    else next.push([from, to]);
  }
  for (const [from, to] of spans) add(from, Math.min(to, start));
  if (pasted) add(start, end + delta);
  for (const [from, to] of spans) add(Math.max(from, end) + delta, to + delta);
  return next;
}
