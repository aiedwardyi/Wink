import { memo } from "react";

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

/** A PC's CPU and memory, drawn like the Usage page's bars. */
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
