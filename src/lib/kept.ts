import { createElement, memo, useSyncExternalStore, type ComponentType } from "react";

/** What a pane shows, and the same once the server has said it to this question. Draw `shown`, act only on `confirmed`. */
export interface Answer<V> { readonly shown: V; readonly confirmed?: V }
export const fresh = <V,>(value: V): Answer<V> => ({ shown: value, confirmed: value });
/** Asked again, or from before: still shown, no longer acted on. */
export const stale = <V,>(answer: Answer<V>): Answer<V> => (answer.confirmed === undefined ? answer : { shown: answer.shown });

const all = new Set<{ clear(): void }>();
const panes = new Set<() => void>();
let dropped = false;

/** What a pane keeps in memory to reopen on. It comes back unconfirmed. All of it goes when the session ends, and an answer still on its way adds nothing. */
export class Kept<V> {
  readonly #values = new Map<string, V>();

  constructor() {
    all.add(this.#values);
  }

  get size() { return this.#values.size; }
  has(key: string) { return this.#values.has(key); }
  keys() { return this.#values.keys(); }
  delete(key: string) { return this.#values.delete(key); }

  get(key: string): Answer<V> | undefined {
    return this.#values.has(key) ? { shown: this.#values.get(key)! } : undefined;
  }

  set(key: string, value: V): void {
    if (!dropped) this.#values.set(key, value);
  }
}

export function dropKept(): void {
  if (dropped) return;
  dropped = true;
  for (const each of all) each.clear();
  for (const restart of panes) restart();
}

const watch = (restart: () => void) => {
  panes.add(restart);
  return () => void panes.delete(restart);
};

/** A pane that shows answers starts over when the session ends, so what is on screen goes with what is kept. */
export function keptPane<P extends object>(Pane: ComponentType<P>) {
  return memo(function KeptPane(props: P) {
    return createElement(Pane, { ...props, key: String(useSyncExternalStore(watch, () => dropped)) });
  });
}
