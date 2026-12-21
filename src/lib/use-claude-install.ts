import { useEffect, useState } from "react";
import type { InstanceInfo } from "@/state/store";
import { usageAccount } from "./accounts";

export function useClaudeInstall(instances: InstanceInfo[] | null) {
  const [install, setInstall] = useState<{ id: string; confirmed: string[] }>();
  const begin = (base: InstanceInfo) => {
    if (window.ogb?.platform !== "darwin" || base.driverKind !== "claudeAgent") return;
    setInstall({ id: base.instanceId, confirmed: [] });
  };

  // A later inconclusive check can keep a sign-in confirmed since this install.
  useEffect(() => {
    if (!install || !instances) return;
    const base = instances.find((row) => row.instanceId === install.id);
    if (base?.snapshot.state !== "available") return;
    const fresh = instances.filter((row) => (row.accountOf ?? row.instanceId) === install.id
      && row.snapshot.state === "available" && row.loginState !== "pending"
      && row.snapshot.authenticated && !row.snapshot.retainedSignIn && !install.confirmed.includes(row.instanceId));
    if (fresh.length) setInstall({ ...install, confirmed: [...install.confirmed, ...fresh.map((row) => row.instanceId)] });
  }, [instances, install]);

  const needsCheck = (base: InstanceInfo, id: string) => install?.id === base.instanceId && !install.confirmed.includes(id);
  const check = (row: InstanceInfo): InstanceInfo => {
    if (install?.id !== row.instanceId || !instances) return row;
    const selected = row.pickerSnapshot && usageAccount(instances, row.instanceId);
    const snapshot = row.pickerSnapshot ?? row.snapshot;
    const retained = snapshot.retainedSignIn && needsCheck(row, selected?.instanceId ?? row.instanceId);
    if (!retained && selected?.loginState !== "pending") return row;
    const checked = { ...snapshot, authenticated: undefined };
    return row.pickerSnapshot ? { ...row, pickerSnapshot: checked } : { ...row, snapshot: checked };
  };
  return { begin, check, needsCheck };
}
