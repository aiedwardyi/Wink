type Json = string | number | boolean | null | undefined | Json[] | Fields;
interface Fields { [key: string]: Json }

const isFields = (value: Json): value is Fields => value instanceof Object && !Array.isArray(value);
const idOf = (value: Json) => (isFields(value) ? value.id : undefined);

/**
 * A fresh answer from the server, with each part that equals the one held before kept as the same object, all the way up.
 * So memoized rows and hooks redraw for what changed and for nothing else. List items are matched by `id`.
 */
export function keepUnchanged<T extends object>(before: T | undefined, next: T): T {
  // SAFETY: answers are parsed JSON, and every part kept is `next`'s own or one from `before` that equals it.
  return keep(before as Json, next as Json) as T;
}

function keep(before: Json, next: Json): Json {
  if (before === next) return next;
  if (Array.isArray(before) && Array.isArray(next)) {
    const byId = new Map(before.map((item) => [idOf(item), item]));
    const kept = next.map((item, at) => keep(idOf(item) === undefined ? before[at] : byId.get(idOf(item)), item));
    return kept.length === before.length && kept.every((item, at) => item === before[at]) ? before : kept;
  }
  if (!isFields(before) || !isFields(next)) return next;
  const kept: Fields = {};
  const keys = Object.keys(next);
  for (const key of keys) kept[key] = keep(before[key], next[key]);
  return keys.length === Object.keys(before).length && keys.every((key) => key in before && kept[key] === before[key]) ? before : kept;
}
