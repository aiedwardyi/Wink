// The Google account live sync acts for. Drive sync stops when Google stops authorizing the account, or when
// the mirror in use belongs to another account; live sync stops with it, so a PC that lost access gets nothing.
import { createHash } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";

import { writeFileAtomic } from "../atomic.ts";
import type { GoogleAccount, GoogleAccountState } from "../google-account.ts";

/** The signed-in owner while Google still authorizes it and owns the mirror in use, else null. A folder Drive sync does not keep has no mirror owner. */
export function liveSyncOwner(state: GoogleAccountState, sub: string | null | undefined, mirrorOwner: string | undefined): string | null {
  if (!sub || (state !== "signed-in" && state !== "offline")) return null;
  return mirrorOwner === undefined || mirrorOwner === sub ? sub : null;
}

/** The same on every PC of one person, and tells nobody else who that is. */
export const ownerMark = (sub: string | null) => sub && createHash("sha256").update(`wink-owner:${sub}`).digest("hex");

/** Keeps on disk who is signed in, for the person's other PCs that ask over ssh. Its own file: older builds read profile-sync.json and the Google binding strictly. */
export function keepSignedIn(dataDir: string, account: Pick<GoogleAccount, "status" | "owner" | "onSession" | "onState">): void {
  const file = join(dataDir, "signed-in.json");
  const keep = () => {
    const { state } = account.status();
    const owner = ownerMark(liveSyncOwner(state, account.owner()?.sub, undefined));
    // Pending says nothing yet, and a PC nobody ever signed in to gets no file.
    if (state === "pending" || (!owner && !existsSync(file))) return;
    try {
      writeFileAtomic(file, JSON.stringify({ owner }));
    } catch (error) {
      // No word is a no, an old one could be a wrong yes.
      rmSync(file, { force: true });
      console.error("signed-in.json was not saved", error);
    }
  };
  account.onSession(keep);
  account.onState(keep);
  keep();
}
