import { memo } from "react";

import { cn } from "@/lib/cn";
import { useI18n } from "@/lib/i18n";
import { Cells } from "./UsageBars";

/** CPU busy share and memory in use, sampled on that PC. */
export interface PcLoad {
  cpu: number;
  memUsed: number;
  memTotal: number;
}

const GB = 1024 ** 3;

const memoryPercent = (load: PcLoad) => Math.round((100 * load.memUsed) / load.memTotal);
// The Usage bars' steps, so a busy PC reads like a nearly spent plan.
const warmth = (percent: number) => (percent >= 90 ? "text-danger" : percent >= 75 ? "text-warning" : undefined);

function LoadMeter({ id, label, percent, detail }: { id: string; label: string; percent: number; detail?: string }) {
  const { t } = useI18n();
  return (
    <div role="group" data-load={id} className="usage-meter" aria-label={t("settings.devices.loadInUse", { label, percent })}>
      <span aria-hidden="true" className="whitespace-nowrap">{label}</span>
      <Cells percent={percent} used={percent} />
      <span aria-hidden="true" className="usage-figures">
        <span data-left="" className="whitespace-nowrap tabular-nums">{percent}%</span>
        {detail && <span className="usage-reset min-w-0 whitespace-nowrap tabular-nums text-ink-secondary">{detail}</span>}
      </span>
    </div>
  );
}

/** A PC's CPU and memory, drawn like the Usage page's bars; its record brings a new sample every 30 s. */
export const PcLoadBars = memo(function PcLoadBars({ load }: { load: PcLoad }) {
  const { t } = useI18n();
  const gb = (bytes: number) => (bytes / GB).toFixed(1);
  return (
    <div data-account-bars="" data-pc-load="">
      <LoadMeter id="cpu" label={t("settings.devices.cpu")} percent={load.cpu} />
      <LoadMeter id="memory" label={t("settings.devices.memory")} percent={memoryPercent(load)}
        detail={t("settings.devices.memoryOf", { used: gb(load.memUsed), total: gb(load.memTotal) })} />
    </div>
  );
});

/** One line for the PC menu: "CPU 23% · Memory 41%". */
export const PcLoadLine = memo(function PcLoadLine({ load }: { load: PcLoad }) {
  const { t } = useI18n();
  const figure = (id: string, label: string, percent: number) => (
    <span data-load={id} aria-label={t("settings.devices.loadInUse", { label, percent })}>
      <span aria-hidden="true">{label} </span>
      <span aria-hidden="true" className={cn("tabular-nums text-ink transition-colors", warmth(percent))}>{percent}%</span>
    </span>
  );
  return (
    <span data-pc-load="" className="flex flex-wrap gap-x-1.5 whitespace-nowrap text-[12px] leading-4 text-ink-secondary">
      {figure("cpu", t("settings.devices.cpu"), load.cpu)}
      <span className="flex gap-1.5">
        <span aria-hidden="true">·</span>
        {figure("memory", t("settings.devices.memory"), memoryPercent(load))}
      </span>
    </span>
  );
});
