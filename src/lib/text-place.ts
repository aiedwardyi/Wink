/** Where somebody reads in a text: the line at the top of its box, and what they marked. */
export interface TextPlace {
  text: string;
  line: number;
  /** How far the line's top stands below the box's; null at the very start, which stays the start. */
  offset: number | null;
  marked: [number, number] | null;
  /** The box as it was left, to tell whether somebody moved since. */
  left?: { top: number; marked: [number, number] | null };
}

const starts = (text: string) => {
  const at = [0];
  for (let next = text.indexOf("\n"); next >= 0; next = text.indexOf("\n", next + 1)) at.push(next + 1);
  return at;
};

const lineOf = (at: readonly number[], offset: number) => {
  let low = 0;
  let high = at.length - 1;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (at[mid]! <= offset) low = mid;
    else high = mid - 1;
  }
  return low;
};

/** Finds the line that a line became: the same words with the most of the same lines around them, else its place after the last line that stayed. */
export function followLines(before: readonly string[], after: readonly string[]): (line: number) => number {
  let head = 0;
  while (head < before.length && head < after.length && before[head] === after[head]) head++;
  let tail = 0;
  while (tail < before.length - head && tail < after.length - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail++;
  const places = new Map<string, number[]>();
  for (let to = head; to < after.length - tail; to++) {
    const same = places.get(after[to]!);
    if (same) same.push(to);
    else places.set(after[to]!, [to]);
  }
  const around = (line: number, to: number) => {
    let same = 0;
    for (const step of [-1, 1]) for (let by = step; Math.abs(by) <= 8 && before[line + by] !== undefined && before[line + by] === after[to + by]; by += step) same++;
    return same;
  };
  const found = (line: number) => {
    let best = -1;
    let most = -1;
    for (const to of places.get(before[line]!) ?? []) {
      const same = around(line, to);
      if (same > most || (same === most && Math.abs(to - line) < Math.abs(best - line))) [best, most] = [to, same];
    }
    return best;
  };
  return (line) => {
    if (line < head) return line;
    if (line >= before.length - tail) return line + after.length - before.length;
    for (let at = line; at >= head; at--) {
      // an empty line or a lone bracket stands everywhere, so it only finds itself
      const to = at === line || (before[at]!.trim() && (places.get(before[at]!)?.length ?? 0) <= 8) ? found(at) : -1;
      if (to >= 0) return Math.min(to + line - at, after.length - 1);
    }
    return Math.min(line, after.length - 1);
  };
}

/** Finds the words from `lo` to `hi` again: whole in what changed, with the most of the same text around them, else the part that stayed if that is half of them. */
function followWords(before: string, after: string, lo: number, hi: number): [number, number] | null {
  const words = before.slice(lo, hi);
  if (!words) return null;
  const grown = after.length - before.length;
  let head = 0;
  while (head < before.length && before[head] === after[head]) head++;
  let tail = before.length;
  while (tail > head && tail + grown > head && before[tail - 1] === after[tail - 1 + grown]) tail--;
  const context = 500;
  const here = lo >= tail ? lo + grown : lo;
  if (Math.min(lo, here) >= context && hi + context <= before.length && after.startsWith(before.slice(lo - context, hi + context), here - context)) {
    return [here, here + words.length];
  }
  // Bound the work even for overlapping copies of a long selection.
  let budget = 4_000_000;
  let [best, most] = [-1, -1];
  for (let at = after.indexOf(words); at >= 0; at = after.indexOf(words, at + 1)) {
    budget -= words.length;
    if (budget < 0) return null;
    if (at + words.length <= head && at !== lo) continue;
    if (at >= tail + grown && at !== lo + grown) continue;
    budget -= 2 * context;
    let same = 0;
    for (let by = 1; by < context && by <= lo && before[lo - by] === after[at - by]; by++) same++;
    for (let by = 0; by < context && hi + by < before.length && before[hi + by] === after[at + words.length + by]; by++) same++;
    if (same > most) [best, most] = [at, same];
    else if (same === most) best = -1;
  }
  if (most >= 0) return best < 0 ? null : [best, best + words.length];
  const [left, right] = [Math.max(lo, Math.min(hi, head)), Math.min(hi, Math.max(lo, tail))];
  if ((left - lo + hi - right) * 2 < words.length) return null;
  return [left > lo ? lo : right + grown, right < hi ? hi + grown : left];
}

const textOf = (box: HTMLElement) => (box.firstChild instanceof Text ? box.firstChild : null);

function lineTop(box: HTMLElement, node: Text, start: number) {
  const range = document.createRange();
  // the empty line after the last break has nothing to measure
  const at = Math.min(start, node.length - 1);
  range.setStart(node, at);
  range.setEnd(node, at + 1);
  return range.getBoundingClientRect().top - box.getBoundingClientRect().top;
}

function marks(node: Text): [number, number] | null {
  const marked = getSelection();
  return marked && !marked.isCollapsed && marked.anchorNode === node && marked.focusNode === node ? [marked.anchorOffset, marked.focusOffset] : null;
}

/** The place in `box`; the `last` one while nobody moved since it was put there, so a file caught half written takes nothing away. */
export function readPlace(box: HTMLElement, last?: TextPlace): TextPlace | undefined {
  const node = textOf(box);
  const marked = node && marks(node);
  if (last?.left && last.left.top === box.scrollTop && String(last.left.marked) === String(marked)) return last;
  if (!node) return undefined;
  const at = starts(node.data);
  if (!box.scrollTop) return { text: node.data, line: 0, offset: null, marked };
  let low = 0;
  let high = at.length - 1;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (lineTop(box, node, at[mid]!) <= 0) low = mid;
    else high = mid - 1;
  }
  return { text: node.data, line: low, offset: lineTop(box, node, at[low]!), marked };
}

/** Brings a line to the top of `box`, counted from 1 as a link does. */
export function putLine(box: HTMLElement, line: number) {
  const node = textOf(box);
  if (!node) return;
  const at = starts(node.data);
  box.scrollTop += lineTop(box, node, at[Math.max(1, Math.min(line, at.length)) - 1]!);
}

/** Puts `place` back in a box that shows a newer text. */
export function putPlace(box: HTMLElement, place: TextPlace): TextPlace {
  const node = textOf(box);
  if (node && (place.offset !== null || place.marked)) {
    const before = place.text.split("\n");
    const after = node.data.split("\n");
    const from = starts(place.text);
    const to = starts(node.data);
    const follow = followLines(before, after);
    if (place.offset !== null) box.scrollTop += lineTop(box, node, to[follow(place.line)]!) - place.offset;
    if (place.marked) {
      const [lo, hi] = [Math.min(...place.marked), Math.max(...place.marked)];
      const [first, last] = [lineOf(from, lo), lineOf(from, hi)];
      const stays = (line: number) => after[follow(line)] === before[line];
      const unique = (line: string) => after.indexOf(line) === after.lastIndexOf(line);
      const now = stays(first) && (first === last ? unique(before[first]!) : stays(last))
        ? [to[follow(first)]! + lo - from[first]!, to[follow(last)]! + hi - from[last]!]
        : followWords(place.text, node.data, lo, hi);
      if (place.marked[0] > lo) now?.reverse();
      if (now) getSelection()?.setBaseAndExtent(node, now[0]!, node, now[1]!);
    }
  }
  return { ...place, left: { top: box.scrollTop, marked: node && marks(node) } };
}
