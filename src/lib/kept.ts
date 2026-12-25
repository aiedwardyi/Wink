const all = new Set<{ clear(): void }>();
let dropped = false;

/** What a pane keeps in memory to reopen on. All of it goes when the session ends, and an answer still on its way adds nothing. */
export class Kept<V> extends Map<string, V> {
  constructor() {
    super();
    all.add(this);
  }

  override set(key: string, value: V): this {
    return dropped ? this : super.set(key, value);
  }
}

export function dropKept(): void {
  dropped = true;
  for (const each of all) each.clear();
}
