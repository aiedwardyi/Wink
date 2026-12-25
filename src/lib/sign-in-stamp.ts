import { TYPED_KEYS } from "./drafts";

/** The sign-in this browser's storage belongs to. Signing out clears it, and the next page load writes another. */
const STAMP_KEY = "wink-sign-in";
/** Two tabs that open at the same moment can each write one. */
const SAME_MOMENT_MS = 10_000;
let mine: number | undefined;

const stored = () => Number(localStorage.getItem(STAMP_KEY));

/** False once the sign-in this page loaded with has ended: nothing it was sent may be stored any more. */
export function signInStands(): boolean {
  try {
    return mine === undefined || Math.abs(stored() - mine) < SAME_MOMENT_MS;
  } catch {
    return true;
  }
}

/** Every localStorage and sessionStorage write of this page, but the person's own words, asks signInStands() from here on. */
export function guardStorage(): void {
  try {
    if (!stored()) localStorage.setItem(STAMP_KEY, String(Date.now()));
    mine = stored() || undefined;
  } catch {
    return; // blocked or full: the page saves what it can, as without a stamp
  }
  const { setItem } = Storage.prototype;
  Storage.prototype.setItem = function (key, value) {
    if (signInStands() || TYPED_KEYS.some((typed) => key.startsWith(typed))) setItem.call(this, key, value);
  };
}

/** This page's session is gone, so its other tabs stop too. A newer sign-in keeps its own stamp. */
export function endSignIn(): void {
  try {
    if (mine !== undefined && signInStands()) localStorage.removeItem(STAMP_KEY);
  } catch {
    /* blocked site data holds no stamp */
  }
}
