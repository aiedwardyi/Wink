import type { AppConfig } from "./config.ts";
import { googleProfileFill, type GoogleAccount } from "./google-account.ts";

export function watchGoogleProfile(
  account: GoogleAccount,
  current: () => AppConfig["profile"],
  saveImage: (bytes: Buffer, mime: string) => string | null,
  apply: (fill: NonNullable<AppConfig["profile"]>) => void,
  fetch = globalThis.fetch,
): void {
  const fill = () => {
    const token = account.idToken();
    const sub = account.owner()?.sub;
    if (!token || !sub) return;
    void googleProfileFill(token, sub, current, saveImage, fetch).then((patch) => {
      if (!patch || account.owner()?.sub !== sub) return;
      apply(patch.avatarUrl ? { ...patch, googleAvatarUrl: patch.avatarUrl } : patch);
    }).catch((error) => console.warn(`[google] profile fill failed: ${error instanceof Error ? error.message : String(error)}`));
  };
  account.onIdToken(fill);
  account.onSession(() => {
    if (account.idToken()) return fill();
    const profile = current();
    if (account.owner() && !profile?.avatarUrl && !profile?.avatarCleared) {
      void account.freshIdToken().catch(() => {});
    }
  });
}
