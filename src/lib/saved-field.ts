import { useMemo, useSyncExternalStore } from "react";
import { z } from "zod";
import { saveField } from "../../shared/saved-field";
import type { TypedKey } from "./drafts";

const editSchema = z.object({ text: z.string(), id: z.string() });
type Edit = z.infer<typeof editSchema>;

function stored(key: TypedKey): Edit | null {
  try {
    const edit = editSchema.safeParse(JSON.parse(localStorage.getItem(key) ?? "null"));
    return edit.success ? edit.data : null;
  } catch {
    return null;
  }
}

function field(key?: TypedKey) {
  let draft = key ? stored(key) : null;
  let saving = false;
  let cancelled = false;
  let sending: string | undefined;
  let error: string | null = null;
  const listeners = new Set<() => void>();
  const notify = () => { for (const listener of listeners) listener(); };
  const read = () => draft;
  const setError = (message: string | null) => {
    if (message && cancelled) return;
    error = message;
    notify();
  };
  const begin = () => {
    if (saving) return;
    saving = true;
    error = null;
    notify();
    return () => {
      saving = false;
      cancelled = false;
      notify();
    };
  };
  const change = (text: string | null) => {
    const before = draft;
    if (text === null) error = null;
    draft = text === null ? null : { text, id: crypto.randomUUID() };
    if (key) try {
      if (draft) localStorage.setItem(key, JSON.stringify(draft));
      else if (before && stored(key)?.id === before.id) localStorage.removeItem(key);
    } catch {
      // A full store still leaves the words here when the editor reopens.
    }
    notify();
  };
  const receipt = (sent = draft?.text) => {
    sending = sent;
    const edit = saveField(read);
    return (apply?: () => void) => edit.settle(() => {
      if (draft?.text !== sent) return;
      change(null);
      apply?.();
    });
  };
  return {
    read, receipt, begin, setError, error: () => error,
    /** Cancel of the words being saved also drops the refusal still on its way: it is about words that are gone. */
    change(text: string | null) {
      if (saving && text === null && draft?.text === sending) cancelled = true;
      change(text);
    },
    move(id: string): void {
      if (!draft) return;
      const next = savedField(id);
      if (next.read()) return;
      next.change(draft.text);
      change(null);
    },
    capture: () => saveField(read),
    saving: () => saving,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    async save<T>(write: () => Promise<T>, saved?: (result: T) => void) {
      const done = begin();
      if (!done) return;
      const settle = receipt();
      try {
        const result = await write();
        settle(() => saved?.(result));
      } catch (cause) {
        if (!cancelled) throw cause;
      } finally {
        done();
      }
    },
  };
}

const fields = new Map<string, ReturnType<typeof field>>();

function savedField(id: string) {
  let found = fields.get(id);
  if (!found) {
    found = field(`omb-field-draft:${id}`);
    fields.set(id, found);
  }
  return found;
}

/** Without an id the words stay in the mounted editor only. */
export function useSavedField(id?: string) {
  const source = useMemo(() => id ? savedField(id) : field(), [id]);
  const draft = useSyncExternalStore(source.subscribe, source.read, () => null);
  const saving = useSyncExternalStore(source.subscribe, source.saving, () => false);
  const error = useSyncExternalStore(source.subscribe, source.error, () => null);
  return {
    draft: draft?.text ?? null, change: source.change, save: source.save, receipt: source.receipt,
    capture: source.capture, begin: source.begin, move: source.move, saving, error, setError: source.setError,
  };
}

/** An unsubmitted form closes without leaving a draft for the next creation. */
export function useSubmittedField(id: string) {
  const local = useSavedField();
  const pending = useSavedField(id);
  const draft = local.draft ?? pending.draft;
  return {
    draft, capture: local.capture, begin: local.begin,
    change(text: string | null) {
      local.change(text);
      if (pending.draft !== null || text === null) pending.change(text);
    },
    receipt() {
      pending.change(draft ?? "");
      return pending.receipt();
    },
  };
}

export function savingGroupName(id: string, name: string) {
  return savedField(`group:${id}:name`).receipt(name);
}

export function savingBotFields(botId: string, patch: { name?: string; title?: string; description?: string }) {
  const receipts = (["name", "title", "description"] as const).flatMap((key) => {
    const text = patch[key];
    return text === undefined ? [] : [savedField(`bot:${botId}:${key}`).receipt(text)];
  });
  return () => { for (const settle of receipts) settle(); };
}
