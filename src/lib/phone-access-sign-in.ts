export type GoogleAccountStatus = { state: string; email?: string };

export const needsGoogleSignIn = (google: GoogleAccountStatus | null) =>
  google?.state === "signed-out" || google?.state === "needs-sign-in";

export async function phoneAccessSignInAccount(google: GoogleAccountStatus | null, loadGoogle: () => Promise<GoogleAccountStatus | null>) {
  const account = window.ogb?.googleAccount;
  if (!account) return;
  if (needsGoogleSignIn(google ?? (await loadGoogle()))) return account;
}
