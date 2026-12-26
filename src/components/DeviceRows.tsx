import { useState, type ReactNode } from "react";

import { leaveFor } from "@/lib/back-navigation";
import { cn } from "@/lib/cn";
import { onThisPc } from "@/lib/devices-setup";
import { useI18n } from "@/lib/i18n";
import { ServerError } from "@/lib/server-error-text";
import { isTerminalSkin, useSkin } from "@/lib/skins";
import { Presence } from "@/lib/use-presence";
import { api } from "@/state/store";
import { ConfirmDialog } from "./ConfirmDialog";
import { StepMark } from "./DeviceSetupParts";
import { DeviceIcon, loadOf, useDevices, type DeviceItem } from "./DeviceSwitcher";
import { Fold } from "./Fold";
import { PcLoadBars, type PcLoad } from "./PcLoadBars";
import { ROW_BUTTON } from "./SettingsPrimitives";
import { AccountGroup } from "./UsageDesk";

const OPEN_BUTTON = cn(ROW_BUTTON, "border-transparent bg-accent font-medium text-accent-ink not-disabled:hover:bg-accent not-disabled:hover:brightness-110 focus-visible:bg-accent");

export const ROW_ICON = "size-[18px] shrink-0 text-ink-secondary";
const ROW = "min-w-0 border-hairline/70 [&+&]:border-t";

export function DevicesGroup({ label, children }: { label: string; children: ReactNode }) {
  return <AccountGroup label={label} terminal={isTerminalSkin(useSkin())}>{children}</AccountGroup>;
}

export function DevicesSection({ title, hideTitle, after, children, ...data }: { title: string; hideTitle?: boolean; after?: ReactNode; children: ReactNode; [data: `data-${string}`]: string }) {
  return (
    <section {...data} className={cn("min-w-0", hideTitle && "[&>.usage-group]:mt-0!")}>
      {!hideTitle && <h3 className="text-[14px] font-semibold leading-5 text-ink">{title}</h3>}
      <DevicesGroup label={title}>{children}</DevicesGroup>
      {after}
    </section>
  );
}

/** A Usage row: an icon, the name, one grey line, one right slot. `ready` labels the green check before the name; `children` open under the row. */
export function DeviceRow({ icon, name, sub, control, ready, quiet, children }: { icon?: ReactNode; name: string; sub?: ReactNode; control?: ReactNode; ready?: string; quiet?: boolean; children?: ReactNode }) {
  return (
    <div data-account-row="" className={cn(ROW, icon && "grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 [&>:not(:first-child)]:col-start-2")}>
      {icon && <span aria-hidden="true" className="flex h-[22px] items-center">{icon}</span>}
      <div className="usage-account-head">
        <div className="usage-account-identity min-w-0">
          <span data-device-name="" className={cn("min-w-0 break-words", ready && "flex gap-1.5", quiet && "text-ink-secondary")}>
            {ready ? <>
              <span className="flex h-[22px] shrink-0 items-center"><StepMark done step={0} label={ready} className="size-[22px] [&>svg]:size-3" /></span>
              <span className="min-w-0">{name}</span>
            </> : name}
          </span>
          {/* .usage-email is unlayered CSS, so only an inline style lets the help lines wrap. */}
          {sub && <span className="usage-email" style={{ whiteSpace: "normal" }}>{sub}</span>}
        </div>
        {control && <div className="usage-control flex h-[22px] items-center">{control}</div>}
      </div>
      {children}
    </div>
  );
}

/** A whole row that is one button and opens what sits right under it. Folded, it takes its box's bottom corners, so the last row of a card fills to its edge. */
export function RowButton({ icon, open, controls, disabled, onPress, children }: { icon: ReactNode; open: boolean; controls: string; disabled?: boolean; onPress: () => void; children: ReactNode }) {
  return (
    <button type="button" data-row-button="" disabled={disabled} aria-expanded={open} aria-controls={controls} onClick={onPress}
      className="relative flex w-full items-center gap-3 border-hairline/70 px-3 py-2.5 text-[13px] font-medium leading-5 text-ink-secondary not-first:border-t not-disabled:hover:bg-raised/50 not-disabled:hover:text-ink disabled:opacity-50 aria-[expanded=false]:rounded-b-[inherit]">
      {icon}
      {children}
    </button>
  );
}

/** A blank row the height of a device row, held until a list first answers. */
export const PendingRow = ({ sub, children }: { sub?: boolean; children?: ReactNode }) => <DeviceRow name={"\u00a0"} sub={sub ? "\u00a0" : undefined} control={<span />}>{children}</DeviceRow>;

/** A row's CPU and memory lines, or their room until the numbers arrive. */
const LoadLines = ({ load, open = true, instant }: { load?: PcLoad; open?: boolean; instant?: boolean }) =>
  <Fold open={open} instant={instant} className="max-sm:col-span-full!">{load ? <PcLoadBars load={load} /> : <div data-load-room="" className="h-11" />}</Fold>;

type ComputerList = {
  alone?: boolean;
  header?: (here: Pick<DeviceItem, "name" | "laptop">, others: DeviceItem[]) => ReactNode;
};

export function YourDevices(props: ComputerList) {
  return <PcList roster={useDevices(true, true, true, "all")} {...props} />;
}

const pcOrder = (device: DeviceItem) => device.offline ? 2 : device.checking ? 1 : 0;

export function PcList({ roster, mobile = false, alone = false, header }: ComputerList & { roster: ReturnType<typeof useDevices>; mobile?: boolean }) {
  const { t } = useI18n();
  const [devices, reload, known, loads] = roster;
  const title = t(mobile ? "settings.devices.otherPcs" : "settings.devices.yours");
  const thisPc = t(window.ogb?.platform === "darwin" ? "settings.devices.thisMac" : "settings.devices.thisPc");
  const [opening, setOpening] = useState<string | null>(null);
  const [removing, setRemoving] = useState<{ deviceId: string; name: string } | null>(null);
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ deviceId: string; name: string; index: number; onlyIfListed?: boolean; result: "removePcOnline" | "removePcNoHost" | "removePcError" | "removedPc" } | null>(null);
  const here = devices.find((device) => device.current);
  const others = devices.filter((device) => !device.current);
  if (!mobile) others.sort((a, b) => pcOrder(a) - pcOrder(b));
  if (mobile && !known) return <DevicesSection title={title} data-your-pcs=""><PendingRow /></DevicesSection>;
  const deviceWindow = window.ogb?.deviceWindow;
  const open = (host: string, name: string, relayHost?: string) => {
    if (!deviceWindow) return leaveFor(`https://${host}/`);
    setOpening(host);
    void deviceWindow.open(host, name, relayHost).then((opened) => {
      if (!opened) void reload();
    }, () => void reload()).finally(() => setOpening(null));
  };
  const remove = async (deviceId: string, name: string) => {
    setBusy(true);
    setNotice(null);
    const position = { deviceId, name, index: others.findIndex((device) => device.deviceId === deviceId) };
    let code: string | undefined;
    try {
      await api(`/api/devices/${encodeURIComponent(deviceId)}`, { method: "DELETE" });
      setNotice({ ...position, result: "removedPc" });
    } catch (error) {
      code = error instanceof ServerError && error.status === 409 ? error.code : undefined;
      if (code === "pc-gone") await reload();
      const result = code === "pc-gone" || code === "pc-online" ? "removePcOnline"
        : code === "no-own-host" ? "removePcNoHost" : "removePcError";
      setNotice({ ...position, result, onlyIfListed: code === "pc-gone" });
    } finally {
      setBusy(false);
      setAsking(false);
      if (code !== "pc-gone") void reload();
    }
  };
  const removed = notice?.result === "removedPc";
  const listed = notice && others.some((device) => device.deviceId === notice.deviceId);
  const message = notice && <p key="notice" role={removed ? "status" : "alert"} className={cn(
    listed ? "mt-2" : [ROW, "px-3 py-2"],
    removed ? "text-[12px] leading-[18px] text-ink-secondary" : "text-[12.5px] text-danger",
  )}>{t(`settings.devices.${notice.result}`, { name: notice.name })}</p>;
  const rows: (DeviceItem | null)[] = [...others];
  if (notice && !listed && !notice.onlyIfListed) rows.splice(notice.index, 0, null);
  if (mobile && !rows.length) return null;
  const list = (
    <DevicesSection title={title} data-your-pcs="" after={
      <Presence open={asking}>
        {(leaving) => <ConfirmDialog closing={leaving} title={t("settings.devices.removePcTitle", { name: removing?.name ?? "" })} body={t("settings.devices.removePcBody")}
          confirmLabel={t("settings.phoneAccess.remove")} cancelLabel={t("settings.phoneAccess.cancel")} confirmDisabled={busy}
          onConfirm={() => removing && remove(removing.deviceId, removing.name)} onCancel={() => setAsking(false)} />}
      </Presence>
    }>
      {/* This PC is always online, so its lines always have room. */}
      {mobile ? null : known ? <DeviceRow icon={<DeviceIcon device={here} className={ROW_ICON} />} name={here?.name ?? thisPc} sub={here && thisPc}><LoadLines load={loadOf(loads, here)} /></DeviceRow> : <PendingRow sub><LoadLines /></PendingRow>}
      {rows.map((device) => {
        if (!device) return message;
        const load = loadOf(loads, device);
        const online = !device.offline && !device.checking;
        const sub = device.checking ? t("chrome.deviceChecking") : device.offline ? t("chrome.deviceOffline") : mobile ? undefined : <span className="text-success">{t("settings.devices.online")}</span>;
        return <DeviceRow key={device.deviceId} icon={mobile ? undefined : <DeviceIcon device={device} className={cn(ROW_ICON, device.offline && "opacity-60")} />} name={device.name} quiet={!mobile && device.offline} sub={sub} ready={mobile && online ? t("settings.devices.online") : undefined}
          control={online ? <button type="button" disabled={opening === device.host} onClick={() => open(device.host, device.name, device.relayHost)} className={OPEN_BUTTON}>{t("settings.devices.openButton")}</button>
            : device.offline && onThisPc() ? <button type="button" onClick={() => {
              setRemoving(device);
              setAsking(true);
            }} aria-label={t("settings.phoneAccess.removeAria", { name: device.name })} className={ROW_BUTTON}>{t("settings.phoneAccess.remove")}</button> : null}>
          <LoadLines load={load} open={!device.offline && Boolean(load || (online && device.measured))} instant={mobile} />
          {notice?.deviceId === device.deviceId && message}
        </DeviceRow>;
      })}
      <Fold open={alone && known && !others.length}><div data-account-row="" data-only-this="" className="border-t border-hairline/70 text-[12px] leading-[18px] text-ink-secondary">{t("settings.devices.onlyThis")}</div></Fold>
    </DevicesSection>
  );
  return <>{header?.(here ?? { name: thisPc }, others)}{list}</>;
}
