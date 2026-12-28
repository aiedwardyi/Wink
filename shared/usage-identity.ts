type Snapshot = { authenticated?: boolean; account?: string; accountIdentity?: string };

export function usageIdentity(snapshot: Snapshot): string | null | undefined {
  return snapshot.authenticated === false ? null : snapshot.accountIdentity ?? snapshot.account;
}

/** The sign-in an account row shows: its identity, "" for one it can't name, null when none. */
export function shownLogin(snapshot: Snapshot): string | null {
  return snapshot.authenticated === true ? snapshot.accountIdentity ?? snapshot.account ?? "" : null;
}

const SIGNED_IN = "\0signed-in";

// An unnamed positive check still has an owner, even if it hasn't reported the address yet.
export function usageLogin(snapshot: Snapshot, previous?: string | null) {
  const identity = usageIdentity(snapshot);
  if (identity !== undefined) return identity;
  return snapshot.authenticated === true ? previous ?? SIGNED_IN : previous;
}

export function usageLoginChanged(before: string | null | undefined, after: string | null | undefined): boolean {
  return before !== undefined && after !== undefined && before !== after && !(before === SIGNED_IN && after !== null);
}

type AccountSlot = { instanceId: string; accountOf?: string; accountMain?: boolean; drain?: { destinationId: string; phase: string } };

export function usageAccount<T extends AccountSlot>(instances: readonly T[], instanceId: string): T | undefined {
  const selected = instances.find((instance) => instance.instanceId === instanceId);
  const account = selected?.accountOf && selected.accountOf !== instanceId ? selected
    : instances.find((instance) => instance.accountOf === instanceId && instance.accountMain) ?? selected;
  const drain = account?.drain;
  return drain && drain.phase !== "failed"
    ? instances.find((instance) => instance.instanceId === drain.destinationId) : account;
}
