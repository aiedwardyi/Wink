import { useCallback, useRef, useState } from "react";
import { ChevronDown } from "lucide-react";

import { onThisPc } from "@/lib/devices-setup";
import { useI18n } from "@/lib/i18n";
import { cn } from "@/lib/cn";
import { revealOnOpen } from "@/lib/reveal-on-open";
import { ConnectDevices } from "./ConnectDevices";
import { DeviceRow, DevicesGroup, YourPcs } from "./DeviceRows";
import { useDevices } from "./DeviceSwitcher";
import { PhoneAccessSettings } from "./PhoneAccessSettings";
import { PhonePairing, pairingOwner } from "./PhonePairing";
import { Fold } from "./Fold";
import { ROW_BUTTON } from "./SettingsPrimitives";

export function PhoneLinkSettings() {
  const { t } = useI18n();
  const [on, setOn] = useState(false);
  const [othersOpen, setOthersOpen] = useState(false);
  const [pair, setPair] = useState({ open: false, id: 0 });
  const [owner] = useState(pairingOwner);
  const [tailscaleOpen, setTailscaleOpen] = useState(false);
  const [paired, setPaired] = useState(0);
  const [signIn, setSignIn] = useState<(() => void) | null>(null);
  const onSignIn = useCallback((open: (() => void) | null) => setSignIn(() => open), []);
  const onPaired = useCallback(() => setPaired((count) => count + 1), []);
  // Each Get Code press mounts a fresh panel, even while the last one is still folding away.
  const togglePairing = useCallback(() => setPair((now) => (now.open ? { ...now, open: false } : { open: true, id: now.id + 1 })), []);
  const closePairing = useCallback(() => setPair((now) => ({ ...now, open: false })), []);
  const otherWays = useRef<HTMLElement>(null);
  const pairing = useRef<HTMLDivElement>(null);
  const tailscale = useRef<HTMLDivElement>(null);
  const remote = !onThisPc();
  const [devices] = useDevices(remote, false, true);
  // Only the PC itself can flip the switch or set up Tailscale, so another device is told where.
  const onPc = remote ? t("settings.devices.onPc", { name: devices.find((device) => device.current)?.name ?? t("settings.devices.thisPc") }) : null;
  // No relay on this PC: Connect from my devices opens the Tailscale QR here instead.
  const showOtherWays = useCallback(() => {
    setOthersOpen(true);
    setTailscaleOpen(true);
    otherWays.current?.scrollIntoView?.({ block: "start" });
  }, []);

  const codeRow = (
    <DeviceRow name={t("settings.devices.codeInstead")} sub={onPc && !on ? onPc : t("settings.devices.codeInsteadHelp")}
      control={onPc && !on ? null : <button type="button" disabled={!on && !signIn} aria-expanded={pair.open} aria-controls="phone-pairing" onClick={() => (on || !signIn ? togglePairing() : signIn())} className={ROW_BUTTON}>{t("settings.devices.getCode")}</button>}>
      <Fold open={pair.open} id="phone-pairing" onOpened={() => revealOnOpen(pairing.current)}>
        <div ref={pairing} className="pt-3"><PhonePairing key={pair.id} owner={owner} onPaired={onPaired} onClose={closePairing} /></div>
      </Fold>
    </DeviceRow>
  );

  return (
    <div data-phone-settings className="usage-sections">
      <PhoneAccessSettings refresh={paired} onPairable={setOn} onNoRelay={showOtherWays} onSignIn={onSignIn} onPc={onPc} codeRow={codeRow} pcs={<YourPcs />} />
      <section ref={otherWays} data-other-ways="" className="min-w-0">
        <button type="button" aria-expanded={othersOpen} aria-controls="devices-other" onClick={() => setOthersOpen((open) => !open)}
          className="group flex items-center gap-2 text-[14px] font-semibold leading-5 text-ink">
          {t("settings.devices.otherWays")}
          <ChevronDown size={14} strokeWidth={2} aria-hidden="true" className={cn("-ml-0.5 shrink-0 text-ink-secondary transition-transform group-hover:text-ink motion-reduce:transition-none", !othersOpen && "-rotate-90")} />
        </button>
        <Fold open={othersOpen} id="devices-other" onOpened={() => revealOnOpen(otherWays.current?.querySelector<HTMLElement>("[role='group']") ?? null)}>
          <DevicesGroup label={t("settings.devices.otherWays")}>
            <DeviceRow name={t("settings.devices.tailscale")} sub={onPc ?? t("settings.devices.tailscaleHelp")}
              control={onPc ? null : <button type="button" aria-expanded={tailscaleOpen} aria-controls="devices-tailscale" onClick={() => setTailscaleOpen((open) => !open)} className={ROW_BUTTON}>{t("settings.devices.setUp")}</button>} />
          </DevicesGroup>
          {/* Below the box: the store QRs need the full width at 360 px. */}
          <Fold open={tailscaleOpen} id="devices-tailscale" onOpened={() => revealOnOpen(tailscale.current)}>
            <div ref={tailscale} className="pt-3"><ConnectDevices /></div>
          </Fold>
        </Fold>
      </section>
    </div>
  );
}
