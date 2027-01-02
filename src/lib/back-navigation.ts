export type BackLayer = { key: string; close: () => void };

declare global {
  interface WindowEventMap {
    "orbit:leave": CustomEvent<string>;
  }
}

/** Another PC's page in the app's own window. The app catches every jump to a PC there, so this page stays. */
export const inPcWindow = () => !window.ogb && /\borbit-desktop\/.*\bElectron\//.test(navigator.userAgent);

/** App rewinds its Back entries, then replaces this page with `url`; a page that stays keeps them. */
export function leaveFor(url: string) {
  if (inPcWindow()) return window.location.replace(url);
  window.dispatchEvent(new CustomEvent("orbit:leave", { detail: url }));
}

export function backDepth(state: unknown): number {
  const depth = (state as { depth?: unknown } | null)?.depth;
  return typeof depth === "number" && depth > 0 ? depth : 0;
}

export class BackNavigation {
  private layers: BackLayer[] = [];
  private pending: BackLayer[] | null = null;
  private retreat = 0;
  private landing = 0;
  private leaving: (() => void) | null = null;
  private change: (() => void) | null = null;

  constructor(private history: Pick<History, "go" | "pushState"> & { state?: unknown }, private note: (back?: string[]) => void = () => {}) {
    // a reload keeps our entries but not the layers they stood for
    const depth = backDepth(history.state);
    if (depth > 0) {
      this.pending = [];
      this.retreat = depth;
      history.go(-depth);
    }
  }

  sync(next: BackLayer[]) {
    if (this.leaving) return;
    if (this.pending) {
      this.pending = next;
      return;
    }
    let common = 0;
    while (!this.change && common < this.layers.length && common < next.length && this.layers[common].key === next[common].key) common++;
    this.layers.splice(0, common, ...next.slice(0, common));
    if (common < this.layers.length) {
      this.retreat = this.layers.length - common;
      this.landing = common;
      this.pending = next;
      this.note();
      this.history.go(-this.retreat);
      return;
    }
    this.change?.();
    this.change = null;
    for (const layer of next.slice(common)) {
      this.layers.push(layer);
      this.history.pushState({ orbitBack: layer.key, depth: this.layers.length }, "");
    }
    if (common < next.length) this.note();
  }

  pop(depth = Math.max(this.layers.length - 1, 0)) {
    if (this.leaving) {
      // history.state lags until a traversal lands, so a repeat leave waits on this one
      this.pending = depth > 0 ? [] : null;
      if (depth > 0) this.history.go(-depth);
      else this.leaving();
      return;
    }
    if (this.pending) {
      if (depth !== this.landing) {
        // a Back press can cancel our rewind or come before it lands, so close what it pressed
        // and keep waiting: a second rewind now could land after the first and leave the app
        const pressed = this.pending.splice(Math.max(this.pending.length - (this.layers.length - depth), 0));
        this.layers.splice(depth);
        this.landing = depth - this.retreat;
        if (pressed.length) this.note(pressed.map((layer) => layer.key));
        while (pressed.length) pressed.pop()?.close();
        // below our first entry it can never land, so stop waiting as if it had
        if (this.landing >= 0) return;
      }
      const next = this.pending;
      this.pending = null;
      this.layers.splice(depth);
      this.sync(next);
      return;
    }
    if (depth > this.layers.length) {
      // Forward into an entry whose layer already closed
      this.pending = this.layers.slice();
      this.retreat = depth - this.layers.length;
      this.landing = this.layers.length;
      this.history.go(-this.retreat);
      return;
    }
    // only a Back press lands here: the app's own rewinds are pending or leaving
    if (this.layers.length > depth) this.note(this.layers.slice(depth).map((layer) => layer.key));
    while (this.layers.length > depth) this.layers.pop()?.close();
  }

  /** Runs `change` on our first entry, then pushes the rest again: a pushed entry copies the address below it. */
  onFirstEntry(change: () => void) {
    this.change = change;
    this.sync(this.pending ?? this.layers.slice());
  }

  /** Rewinds our pushed entries before `go`, so a page that replaces this one can't Back into them. */
  leave(go: () => void) {
    this.leaving = go;
    if (!this.pending) this.pop(backDepth(this.history.state));
  }
}

/** Moves the chat trail to `selectedId`, forgetting ids deleted since. */
export function followSelection(trail: string[], root: string, selectedId: string, exists: (id: string) => boolean) {
  const kept = trail.filter(exists);
  trail.splice(0, trail.length, ...(kept.length ? kept : [root]));
  if (!selectedId || trail.at(-1) === selectedId) return;
  const previous = trail.indexOf(selectedId);
  if (previous >= 0) trail.splice(previous + 1);
  else trail.push(selectedId);
}

/** Nearest id at or before `index` that still exists. */
export function trailTarget(trail: string[], index: number, exists: (id: string) => boolean): string | undefined {
  for (let at = index; at >= 0; at--) if (exists(trail[at])) return trail[at];
  return undefined;
}
