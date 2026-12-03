interface Kept { text: string; base?: string }

class Request {
  constructor(readonly result?: Kept) {}
}

class Transaction {
  error: DOMException | null = null;
  oncomplete = () => {};
  onabort = () => {};
  onerror = () => {};
  constructor(private readonly host: DraftStoreHost) {}
  objectStore() {
    const { kept } = this.host;
    return {
      get: (at: string) => this.done(false, structuredClone(kept.get(at))),
      put: (value: Kept, at: string) => this.done(true, undefined, () => kept.set(at, structuredClone(value))),
      delete: (at: string) => this.done(true, undefined, () => kept.delete(at)),
    };
  }
  private done(write: boolean, result?: Kept, change = () => {}) {
    const finish = () => {
      const refused = write && this.host.refuse;
      if (!refused) change();
      queueMicrotask(() => {
        if (!refused) return this.oncomplete();
        this.error = new DOMException("full", "QuotaExceededError");
        this.onabort();
      });
    };
    if (write && this.host.pending) this.host.pending.push(finish);
    else finish();
    return new Request(result);
  }
}

class Opening {
  result?: { createObjectStore: () => void; transaction: () => Transaction };
  onupgradeneeded = () => {};
  onsuccess = () => {};
  onerror = () => {};
}

/** IndexedDB as the draft store uses it, kept in a map that outlives a restart; while `refuse` is set every write fails,
 * and while `pending` is set writes wait there until `finish`. */
export class DraftStoreHost {
  readonly kept = new Map<string, Kept>();
  refuse = false;
  pending: (() => void)[] | null = null;
  finish() {
    const waiting = this.pending ?? [];
    this.pending = null;
    for (const one of waiting) one();
  }
  readonly indexedDB = {
    open: () => {
      const opening = new Opening();
      queueMicrotask(() => {
        opening.result = { createObjectStore: () => {}, transaction: () => new Transaction(this) };
        opening.onupgradeneeded();
        opening.onsuccess();
      });
      return opening;
    },
  };
}
