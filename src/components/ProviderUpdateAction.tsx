import { useEffect, useRef, useState } from "react";
import { providerVersion, type ProviderUpdate } from "../../shared/provider-update";
import { api, type InstanceInfo } from "@/state/store";
import { startExternalUpdate, updateOutcome } from "@/lib/ai-updates";
import { useI18n } from "@/lib/i18n";
import { ROW_BUTTON } from "./SettingsPrimitives";

/** One action for the engine, including when multiple accounts share its CLI. */
export function ProviderUpdateAction({ instance, reload }: { instance: InstanceInfo; reload: () => Promise<unknown> }) {
  const { t } = useI18n();
  const { instanceId, snapshot } = instance;
  const path = `/api/instances/${encodeURIComponent(instanceId)}/update`;
  const [offer, setOffer] = useState<ProviderUpdate | null>(null);
  const [pending, setPending] = useState(false);
  const running = useRef(false);
  const checkId = useRef(0);
  const [asked, setAsked] = useState(0);

  useEffect(() => {
    if (!window.ogb || snapshot.state !== "available" || !snapshot.version || running.current) return;
    const id = ++checkId.current;
    void api(path).then(({ update }) => {
      if (id === checkId.current) setOffer((last) => update ??
        (last?.installed && providerVersion(snapshot.version) === last.installed && (last.status === "updated" || last.status === "current") ? last : null));
    }).catch(() => { /* Offline checks leave the row alone. */ });
    return () => { checkId.current++; };
  }, [path, snapshot.state, snapshot.version, asked]);
  // Started elsewhere, such as from the update card: ask until it ends.
  const elsewhere = offer?.status === "updating";
  useEffect(() => {
    if (!elsewhere) return;
    const timer = setInterval(() => setAsked((count) => count + 1), 2000);
    return () => clearInterval(timer);
  }, [elsewhere]);

  if (!offer || snapshot.state !== "available") return null;
  if (offer.status === "updated" || offer.status === "current") return <span role="status">v{offer.installed}</span>;

  const apply = async () => {
    if (running.current) return;
    checkId.current++;
    running.current = true;
    setPending(true);
    const finish = startExternalUpdate({
      kind: instance.driverKind, instance, name: instance.displayName,
      from: offer.installed ?? providerVersion(snapshot.version) ?? "", to: offer.latest, phase: "available",
    });
    try {
      const { update } = await api(path, { method: "POST" });
      const result = await updateOutcome(instanceId, update, offer.latest, reload);
      setOffer(result);
      finish?.(result);
    } catch {
      setOffer({ ...offer, status: "failed" });
      finish?.(null);
    } finally {
      running.current = false;
      setPending(false);
    }
  };
  const busy = pending || elsewhere;
  const message = !busy && offer.status === "failed" ? t("engines.updateError") : null;
  const title = t("engines.updateVersion", { name: instance.displayName, version: offer.latest });
  return <span className="flex min-w-0 flex-wrap items-center gap-x-2">
    <button type="button" className={ROW_BUTTON} onClick={() => void apply()} disabled={busy} title={title} aria-label={title}>
      {t(busy ? "engines.updating" : "engines.update")}
    </button>
    {message && <span role="status" className="whitespace-normal">{message}</span>}
  </span>;
}
