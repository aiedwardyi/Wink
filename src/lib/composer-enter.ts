/** What a composer Enter should do. Shift+Enter stays a newline. IME
 * confirm must not send: keyCode 229 and composition start/end are the
 * reliable signals. A stale isComposing flag after composition has ended
 * must not block a real Enter. Hangul is the exception: its Enter commits
 * the syllable and then arrives again as a real Enter, which sends. */

/** "send-after": Ctrl/Cmd+Enter, which waits for the running turn instead of joining it. */
export type ComposerEnterIntent = "send" | "send-after" | "newline" | "none";

export type ComposerEnterEvent = {
  key: string;
  code?: string;
  shiftKey: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  keyCode?: number;
  isComposing?: boolean;
  nativeEvent?: { isComposing?: boolean; keyCode?: number };
};

export type ComposerImeState = {
  /** The Ctrl or Cmd now down is left over from a paste. */
  modUsed?: boolean;
  composing: boolean;
  justEnded: boolean;
  /** The composition that just ended committed Hangul. */
  hangul?: boolean;
  /** Phone keyboards have no Shift+Enter, so Enter stays a newline there. */
  touch?: boolean;
};

export function isHangul(text: string | null | undefined): boolean {
  return /[\u1100-\u11ff\u3130-\u318f\uac00-\ud7af]/.test(text ?? "");
}

export function isComposerEnterKey(event: Pick<ComposerEnterEvent, "key" | "code">): boolean {
  return event.key === "Enter" || event.code === "NumpadEnter";
}

export function isImeKey(event: KeyboardEvent): boolean {
  return event.isComposing || event.keyCode === 229;
}

/** Whether the Ctrl or Cmd now down is left over from a paste: it must not turn the next Enter into Ctrl+Enter. After any other shortcut it still does. */
export function modUsedAfter(event: Pick<ComposerEnterEvent, "key" | "code" | "ctrlKey" | "metaKey"> & { repeat?: boolean }, used: boolean): boolean {
  // an IME names every key "Process", so the code counts too
  const keys = `${event.key} ${event.code}`;
  if (/\b(Control|Meta)/.test(keys)) return used && Boolean(event.repeat);
  if (/\b(Shift|Alt|Enter|NumpadEnter)/.test(keys)) return used;
  return Boolean(event.ctrlKey || event.metaKey) && /\b(v|KeyV)\b/i.test(keys);
}

export function composerEnterIntent(event: ComposerEnterEvent, ime: ComposerImeState): ComposerEnterIntent {
  if (!isComposerEnterKey(event)) return "none";
  if (event.shiftKey || (ime.touch && !event.ctrlKey && !event.metaKey)) return "newline";

  const keyCode = event.keyCode ?? event.nativeEvent?.keyCode;
  const nativeComposing = event.isComposing ?? event.nativeEvent?.isComposing ?? false;

  // Windows IME reports the confirm-Enter as keyCode 229 (Process).
  if (keyCode === 229) return "none";
  if (ime.composing) return "none";
  if (ime.justEnded && !(ime.hangul && keyCode === 13)) return "none";
  // Stuck isComposing after commit: only a real Enter (keyCode 13) sends.
  // A missing keyCode is not 13, so do not take the send-through.
  const send = (event.ctrlKey || event.metaKey) && !ime.modUsed ? "send-after" : "send";
  if (nativeComposing) return keyCode === 13 ? send : "none";
  return send;
}
