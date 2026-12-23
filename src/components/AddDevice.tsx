import { useState, type ReactNode, type RefObject } from "react";
import { Check, Copy, Plus } from "lucide-react";

import { cn } from "@/lib/cn";
import { useI18n } from "@/lib/i18n";
import { revealOnOpen } from "@/lib/reveal-on-open";
import { DeviceRow, DevicesGroup, ROW_ICON, RowButton } from "./DeviceRows";
import { StepMark } from "./DeviceSetupParts";
import { Fold } from "./Fold";
import { ROW_BUTTON } from "./SettingsPrimitives";

/** The page's first card: a drawing, one line on what to do next, and the switch that lets the other devices in. */
export function ReachCard({ picture, line, name, sub, control, children }: { picture: ReactNode; line: string | null; name: string; sub: ReactNode; control: ReactNode; children: ReactNode }) {
  const { t } = useI18n();
  return (
    <section data-reach="" className="min-w-0 [&>.usage-group]:mt-0!">
      <DevicesGroup label={t("settings.devices.addTitle")}>
        <div className="flex flex-col items-center px-4 py-3 text-center text-balance">
          {picture}
          <h3 className="mt-2 text-[15px] font-semibold leading-5 text-ink">{t("settings.devices.addTitle")}</h3>
          <Fold open={line !== null} keep><p data-reach-line="" className="pt-0.5 text-[13px] leading-5 text-ink-secondary">{line}</p></Fold>
        </div>
        <div data-reach-row="" className="flex items-center gap-4 border-t border-hairline/70 px-3 py-2.5">
          <div className="min-w-0 flex-1">
            <div className="text-[15px] font-medium leading-5 text-ink text-balance">{name}</div>
            <div className="text-[12px] leading-[18px] text-ink-secondary wrap-anywhere">{sub ?? "\u00a0"}</div>
          </div>
          {control}
        </div>
      </DevicesGroup>
      {children}
    </section>
  );
}

/** The list's last row: the code and its two steps, open by itself until a phone or browser is signed in (`settled`), then the row itself is the button. */
export function AddDevice({ row, qr, ready, settled, email, site, copy, copied }: {
  row: RefObject<HTMLDivElement | null>;
  /** Absent until this PC is connected. */
  qr: ReactNode;
  /** The code is up or on its way. */
  ready: boolean;
  settled: boolean;
  email?: string;
  site?: string;
  copy: () => void;
  copied: boolean;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const shown = ready && (!settled || open);
  const icon = <Plus aria-hidden="true" className={ROW_ICON} />;
  const steps = [t("settings.devices.stepScan"), email ? t("settings.devices.stepSignIn", { account: email }) : t("settings.devices.stepSignInSame")];
  return (
    <div ref={row} data-add-device="" className="rounded-b-[inherit] border-hairline/70 not-first:scroll-mb-3 not-first:border-t">
      {ready && !settled ? <DeviceRow icon={icon} name={t("settings.devices.add")} /> : (
        <RowButton icon={icon} open={shown} controls="devices-add" disabled={!qr} onPress={() => setOpen(!open)}>
          <span data-device-name="">{t("settings.devices.add")}</span>
        </RowButton>
      )}
      <Fold open={shown} id="devices-add" keep onOpened={() => open && revealOnOpen(row.current)}>
        <div className="flex flex-wrap gap-x-6 gap-y-4 pb-2.5 pl-[42px] pr-3">
          {qr ?? <span data-code-pending="" aria-hidden="true" className="size-[168px] shrink-0 animate-pulse rounded-lg bg-control motion-reduce:animate-none" />}
          <div className="flex min-w-[200px] flex-1 flex-col justify-between gap-4">
            <ol className="flex flex-col gap-3 pt-2">
              {steps.map((step, index) => (
                <li key={step} className="flex items-center gap-3">
                  <StepMark done={false} step={index + 1} label="" />
                  <span className="min-w-0 text-[14px] leading-5 text-ink wrap-anywhere">{step}</span>
                </li>
              ))}
            </ol>
            <Fold open={Boolean(qr)} keep>
              <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 border-t border-hairline/70 pt-3">
                <span data-relay-link="" className="min-w-0 text-[13px] text-ink-secondary wrap-anywhere">{t("settings.devices.onComputer", { site: site ?? "" })}</span>
                <button type="button" onClick={copy} className={cn(ROW_BUTTON, "gap-1.5")}>
                  {copied ? <Check size={13} className="text-success" /> : <Copy size={13} />}
                  {copied ? t("settings.phoneLink.copied") : t("settings.phoneLink.copy")}
                </button>
              </div>
            </Fold>
          </div>
        </div>
      </Fold>
    </div>
  );
}
