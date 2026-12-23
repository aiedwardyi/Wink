import { Mouse } from "lucide-react";
import { Fragment, useEffect, useRef } from "react";
import { useI18n } from "@/lib/i18n";
import type { MessageKey } from "@/lib/i18n-catalog";
import { reducedMotion } from "@/lib/phone-swipe";
import { POINT_ASK, POINT_DRAG, shortcutKeys } from "@/lib/shortcuts";
import { Card } from "./SettingsPrimitives";

type Combo = string[] | typeof POINT_ASK | typeof POINT_DRAG;
type Row = [MessageKey, ...Combo[]];

/** `reveal`: scroll to this row, once per request. */
export function KeyboardShortcuts({ reveal }: { reveal?: MessageKey | null }) {
  const { t } = useI18n();
  const row = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (reveal) row.current?.scrollIntoView({ block: "center", behavior: reducedMotion() ? "instant" : "smooth" });
  }, [reveal]);
  const comboLabel = (combo: Combo) => ("mouse" in combo ? [...combo.keys, t(combo.mouse)] : combo).join(" + ");
  const terminal: Row[] = !window.ogb || window.ogb.terminal ? [["shortcuts.terminal", shortcutKeys("terminal")]] : [];
  const workerPane: Row[] = terminal.length ? [["shortcuts.workerPane", shortcutKeys("workerPane")]] : [];
  const point: Row[] = window.ogb?.platform === "win32" ? [
    ["shortcuts.pointAsk", POINT_ASK],
    ["shortcuts.markArea", POINT_DRAG],
  ] : [];
  const groups: Array<{ title: MessageKey; rows: Row[] }> = [
    { title: "shortcuts.navigation", rows: [
      ["shortcuts.palette", shortcutKeys("palette")],
      ["shortcuts.jump", shortcutKeys("jump")],
      ...workerPane,
      ["shortcuts.themes", shortcutKeys("themes")],
      ["shortcuts.themeCycle", shortcutKeys("themeCycle")],
      ["shortcuts.usage", shortcutKeys("usage")],
      ["shortcuts.usageRefresh", shortcutKeys("usageRefresh")],
      ["shortcuts.modelsIndex", shortcutKeys("modelsIndex")],
    ] },
    { title: "shortcuts.chat", rows: [
      ["shortcuts.model", shortcutKeys("model")],
      ["shortcuts.workers", shortcutKeys("workers")],
      ["shortcuts.media", shortcutKeys("media")],
      ["shortcuts.check", shortcutKeys("check")],
      ["shortcuts.map", shortcutKeys("map")],
      ["shortcuts.folders", shortcutKeys("folders")],
      ["shortcuts.timeline", shortcutKeys("timeline")],
      ...terminal,
      ...point,
      ["shortcuts.queue", shortcutKeys("queue"), [t("shortcuts.holdSend")]],
    ] },
  ];
  return (
    <>
      {groups.map(({ title, rows }) => (
        <Card key={title} title={t(title)}>
          <dl className="divide-y divide-hairline/40">
            {rows.map(([label, ...combos]) => (
              <div key={label} ref={label === reveal ? row : undefined} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-2.5 first:pt-0 last:pb-0">
                <dt className="text-[13px] text-ink">{t(label)}</dt>
                <dd className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-1" aria-label={combos.map(comboLabel).join(" / ")}>
                  {combos.map((combo, i) => (
                    <Fragment key={comboLabel(combo)}>
                      {i > 0 && <span aria-hidden="true" className="text-[12px] text-ink-secondary">/</span>}
                      {("mouse" in combo ? combo.keys : combo).map((key) => <kbd key={key} className="min-w-7 rounded border border-hairline bg-control px-2 py-1 text-center font-mono text-[12px] text-ink-secondary">{key}</kbd>)}
                      {"mouse" in combo && (
                        <span className="inline-flex items-center gap-1 text-[12px] text-ink-secondary">
                          + <Mouse size={14} aria-hidden="true" /> {t(combo.mouse)}
                        </span>
                      )}
                    </Fragment>
                  ))}
                </dd>
              </div>
            ))}
          </dl>
        </Card>
      ))}
    </>
  );
}
