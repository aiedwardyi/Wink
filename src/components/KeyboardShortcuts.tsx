import { Fragment } from "react";
import { useI18n } from "@/lib/i18n";
import type { MessageKey } from "@/lib/i18n-catalog";
import { shortcutKeys } from "@/lib/shortcuts";
import { Card } from "./SettingsPrimitives";

export function KeyboardShortcuts() {
  const { t } = useI18n();
  const terminal: Array<[MessageKey, ...string[][]]> = !window.ogb || window.ogb.terminal ? [["shortcuts.terminal", shortcutKeys("terminal")]] : [];
  const workerPane: Array<[MessageKey, ...string[][]]> = terminal.length ? [["shortcuts.workerPane", shortcutKeys("workerPane")]] : [];
  const point: Array<[MessageKey, ...string[][]]> = window.ogb?.platform === "win32" ? [["shortcuts.pointAsk", shortcutKeys("pointAsk")]] : [];
  const groups: Array<{ title: MessageKey; rows: Array<[MessageKey, ...string[][]]> }> = [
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
              <div key={label} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-2.5 first:pt-0 last:pb-0">
                <dt className="text-[13px] text-ink">{t(label)}</dt>
                <dd className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-1" aria-label={combos.map((keys) => keys.join(" + ")).join(" / ")}>
                  {combos.map((keys, i) => (
                    <Fragment key={keys.join("+")}>
                      {i > 0 && <span aria-hidden="true" className="text-[12px] text-ink-secondary">/</span>}
                      {keys.map((key) => <kbd key={key} className="min-w-7 rounded border border-hairline bg-control px-2 py-1 text-center font-mono text-[12px] text-ink-secondary">{key}</kbd>)}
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
