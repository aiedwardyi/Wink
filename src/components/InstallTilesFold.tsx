import { useSyncExternalStore } from "react";
import { clientId } from "@/lib/api-request";
import { useI18n } from "@/lib/i18n";
import { lazyView } from "@/lib/stale-build";
import type { InstanceInfo } from "@/state/store";
import { ENGINE_GUIDE_BUTTON, EngineGuide } from "./EngineGuide";
import { Fold } from "./Fold";
import { LazyView } from "./LazyView";

const InstallTiles = lazyView(() => import("./InstallTiles"));

export function InstallTilesFold({ open }: { open: boolean }) {
  return <Fold open={open} soft keep><LazyView><InstallTiles /></LazyView></Fold>;
}

export function installsInApp() {
  return window.ogb?.platform === "darwin" && window.ogb.installsInApp === true && !!window.ogb.openEngineInstall;
}

type Phase = "running" | "failed";
let installs = new Map<string, Phase>();
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useInstallsInApp(): ReadonlyMap<string, Phase> {
  return useSyncExternalStore(subscribe, () => installs, () => installs);
}

function update(id: string, phase?: Phase) {
  installs = new Map(installs);
  if (phase) installs.set(id, phase);
  else installs.delete(id);
  for (const listener of listeners) listener();
}

export async function installInApp(id: string, installOnly = false) {
  if (installs.get(id) === "running") return;
  update(id, "running");
  try {
    const result = await window.ogb!.openEngineInstall!(id, installOnly || undefined, installOnly ? undefined : clientId());
    if (result !== "installed") throw new Error("Install failed");
    window.dispatchEvent(new Event("wink:engine-installed"));
    update(id);
  } catch {
    update(id, "failed");
  }
}

export function InAppInstall({ instance, command, installOnly, first, tiles = true, onInstall }: {
  instance: InstanceInfo; command?: string; installOnly?: boolean; first?: boolean; tiles?: boolean; onInstall?: () => void;
}) {
  const { t } = useI18n();
  const id = instance.accountOf ?? instance.instanceId;
  const phase = useInstallsInApp().get(id);
  const running = phase === "running";
  const help = running ? t("engine.installWait") : phase === "failed" ? t(first ? "engineConnect.didntFinish" : "engines.installFailed")
    : first && instance.driverKind === "claudeAgent" ? t("engineConnect.noteHere") : undefined;
  return <>
    <EngineGuide driverKind={instance.driverKind} title={instance.displayName} help={help} command={command} status={!!phase}>
      <button type="button" className={ENGINE_GUIDE_BUTTON} disabled={running} onClick={() => {
        onInstall?.();
        void installInApp(id, installOnly);
      }}>
        {t(running ? "engines.installing" : phase ? "engineConnect.tryAgain" : "engines.install")}
      </button>
    </EngineGuide>
    {tiles && <InstallTilesFold open={running} />}
  </>;
}
