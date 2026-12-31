import { useCallback, useRef, useState } from "react";
import { ChevronDown } from "lucide-react";

import { FRONT_DOOR, onThisPc } from "@/lib/devices-setup";
import { useI18n } from "@/lib/i18n";
import { cn } from "@/lib/cn";
import { revealOnOpen } from "@/lib/reveal-on-open";
import { useIsPhone } from "@/lib/use-phone-swipe";
import { ConnectDevices } from "./ConnectDevices";
import { DeviceRow, DevicesGroup, PcList } from "./DeviceRows";
import { useDevices } from "./DeviceSwitcher";
import { PhoneAccessSettings } from "./PhoneAccessSettings";
import { PhonePairing, pairingOwner, type PairingOwner } from "./PhonePairing";
import { Fold } from "./Fold";
import { RoomCode } from "./RoomCode";
import { ROW_BUTTON } from "./SettingsPrimitives";
import "./PhoneLinkSettings.css";

function PairingRow({ owner, onPaired, mobilePc, onPc, on, signIn }: {
  owner: PairingOwner;
  onPaired: () => void;
  mobilePc?: string;
  onPc: string | null;
  on: boolean;
  signIn: (() => void) | null;
}) {
  const { t } = useI18n();
  const pairing = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [pair, setPair] = useState({ open: false, id: 0 });
  // Each Get Code press mounts a fresh panel, even while the last one is still folding away.
  const togglePairing = () => setPair((now) => (now.open ? { ...now, open: false } : { open: true, id: now.id + 1 }));
  const closePairing = useCallback(() => {
    setPair((now) => ({ ...now, open: false }));
    if (mobilePc) trigger.current?.focus();
  }, [mobilePc]);
  const getCode = (
    <button ref={trigger} type="button" disabled={!on && !signIn} aria-expanded={pair.open} aria-controls="phone-pairing"
      onClick={() => (on || !signIn ? togglePairing() : signIn())} className={cn(ROW_BUTTON, mobilePc && "device-action mt-[7px] border-accent-text")}>
      {t("settings.devices.getCode")}
    </button>
  );
  return (
    <DeviceRow name={t(mobilePc ? "settings.devices.withoutGoogle" : "settings.devices.codeInstead")}
      sub={mobilePc ? t("settings.devices.temporaryAccess", { name: mobilePc }) : onPc && !on ? onPc : t("settings.devices.codeInsteadHelp")}
      control={mobilePc || (onPc && !on) ? null : getCode}>
      {mobilePc && getCode}
      <Fold open={pair.open} id="phone-pairing" onOpened={() => revealOnOpen(pairing.current)}>
        <div ref={pairing} className="pt-3"><PhonePairing key={pair.id} owner={owner} bot={null} onPaired={onPaired} onClose={closePairing} /></div>
      </Fold>
    </DeviceRow>
  );
}

function mobileDevices(phone: boolean) {
  return phone && !window.ogb && !onThisPc();
}

export function PhoneLinkSettings() {
  const { t } = useI18n();
  const [on, setOn] = useState(false);
  const [othersOpen, setOthersOpen] = useState(false);
  const [owner] = useState(pairingOwner);
  const [tailscaleOpen, setTailscaleOpen] = useState(false);
  const [paired, setPaired] = useState(0);
  const [signIn, setSignIn] = useState<(() => void) | null>(null);
  const [openCode, setOpenCode] = useState<string | null>(null);
  const onSignIn = useCallback((open: (() => void) | null) => setSignIn(() => open), []);
  const onPaired = useCallback(() => setPaired((count) => count + 1), []);
  const otherWays = useRef<HTMLElement>(null);
  const tailscale = useRef<HTMLDivElement>(null);
  const remote = !onThisPc();
  const mobile = mobileDevices(useIsPhone());
  const roster = useDevices(remote, mobile, !mobile, mobile ? "others" : "none");
  const current = roster[0].find((device) => device.current);
  const name = current?.name || t(mobile ? "settings.devices.currentPc" : "settings.devices.thisPc");
  const mobilePc = mobile ? { name, pc: current?.name ? t("settings.devices.namedPc", { name }) : name } : undefined;
  // Only the PC itself can flip the switch or set up Tailscale, so another device is told where.
  const onPc = remote ? t("settings.devices.onPc", { name }) : null;
  // No relay on this PC: the switch's row opens the Tailscale steps here instead.
  const showOtherWays = useCallback(() => {
    setOthersOpen(true);
    setTailscaleOpen(true);
    otherWays.current?.scrollIntoView?.({ block: "start" });
  }, []);

  const pairingRow = <PairingRow owner={owner} onPaired={onPaired} mobilePc={mobilePc?.name} onPc={onPc} on={on} signIn={signIn} />;

  return (
    <div data-phone-settings data-mobile-devices={mobile || undefined} className="usage-sections">
      <PhoneAccessSettings key={mobile ? "mobile" : "desktop"} mobilePc={mobilePc} refresh={paired} onPairable={setOn} onNoRelay={showOtherWays} onSignIn={onSignIn} onOpenCode={setOpenCode} onPc={onPc}
        codeRow={mobile && pairingRow} pcs={mobile && <PcList roster={roster} mobile />} />
      <section ref={otherWays} data-other-ways="" className="min-w-0">
        <button type="button" aria-expanded={othersOpen} aria-controls="devices-other" onClick={() => setOthersOpen((open) => !open)}
          className={mobile ? "device-disclosure text-[12px]" : "group flex items-center gap-2 text-[14px] font-semibold leading-5 text-ink"}>
          {t("settings.devices.otherWays")}
          <ChevronDown size={mobile ? 13 : 14} strokeWidth={2} aria-hidden="true" className={mobile ? "shrink-0" : cn("-ml-0.5 shrink-0 text-ink-secondary transition-transform group-hover:text-ink motion-reduce:transition-none", !othersOpen && "-rotate-90")} />
        </button>
        <Fold open={othersOpen} id="devices-other" onOpened={() => revealOnOpen(tailscale.current ?? otherWays.current?.querySelector<HTMLElement>("[role='group']") ?? null)}>
          <DevicesGroup label={t("settings.devices.otherWays")}>
            {!mobile && <>
              {openCode && (
                <DeviceRow name={t("settings.devices.typeCode")}>
                  <div data-open-code="" className="mt-1.5">
                    <RoomCode code={openCode} short={openCode} label={t("settings.devices.openCode")} hint={t("settings.devices.openCodeHint", { site: FRONT_DOOR })} />
                  </div>
                </DeviceRow>
              )}
              {pairingRow}
            </>}
            <DeviceRow name={t("settings.devices.tailscale")} sub={mobilePc ? t("settings.devices.tailscaleOnPc", mobilePc) : onPc ?? t("settings.devices.tailscaleHelp")}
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
