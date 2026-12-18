// The Google account live sync acts for. Drive sync stops when Google stops authorizing the account, or when
// the mirror in use belongs to another account; live sync stops with it, so a PC that lost access gets nothing.
import type { GoogleAccountState } from "../google-account.ts";

/** The signed-in owner while Google still authorizes it and owns the mirror in use, else null. A folder Drive sync does not keep has no mirror owner. */
export function liveSyncOwner(state: GoogleAccountState, sub: string | null | undefined, mirrorOwner: string | undefined): string | null {
  if (!sub || (state !== "signed-in" && state !== "offline")) return null;
  return mirrorOwner === undefined || mirrorOwner === sub ? sub : null;
}
