import { Brain, Moon } from "lucide-react";
import { cn } from "@/lib/cn";
import { useI18n } from "@/lib/i18n";
import { useStoreDispatch, type Bot, type Message } from "@/state/store";
import { restCount, useMemoryClean, type MemoryCleanRun } from "@/lib/memory-clean";
import { trackFeature } from "@/lib/usage-stats";
import { MemoryCleanUndo, MemoryUndoButton } from "./MemoryCleanRow";
import { MemorySaveChip, ROW } from "./MemorySaveChip";

export function MemoryTidyLine({ bot, tidy, run, onUndo }: { bot: string; tidy: NonNullable<NonNullable<Message["tool"]>["tidy"]>; run: MemoryCleanRun | null; onUndo: () => void }) {
  const { t } = useI18n();
  const dispatch = useStoreDispatch();
  const openRow = () => { trackFeature("memory.clean"); dispatch({ type: "toggleSettings", open: true, memory: { cleanup: true } }); };
  const newest = run?.runId === tidy.runId ? run : null;
  const undone = tidy.undoneAt !== undefined || (newest !== null && newest.undoneAt !== null);
  const undoable = !undone && (newest ? newest.undoable : run?.older?.includes(tidy.runId));
  if (tidy.rest) {
    const { back } = tidy.rest;
    const said = restCount(tidy.rest) || tidy.count ? t("chat.memoryTidiedNight") : t(back === 1 ? "chat.memoryTidiedBackOne" : "chat.memoryTidiedBack", { count: back });
    const opens = newest !== null && !undone;
    return (
      <div className="flex justify-start">
        <div className={cn(ROW, "items-start", opens && "relative rounded-lg hover:bg-control has-focus-visible:bg-control")}>
          {opens && <button type="button" data-row-button="" aria-label={t("bot.dreamShow")} className="absolute inset-0 rounded-lg" onClick={openRow} />}
          <span className="inline-flex h-[1.5em] shrink-0 items-center text-accent-text"><Moon size={13} aria-hidden="true" /></span>
          <span className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-2 break-keep">
            {undone ? t("chat.memoryTidyUndone") : said}
            {undoable && <MemoryUndoButton className="-my-1" onUndo={onUndo} />}
          </span>
        </div>
      </div>
    );
  }
  const said = tidy.count === undefined ? t("chat.memoryTidiedUncounted") : t(tidy.count === 1 ? "chat.memoryTidiedOne" : "chat.memoryTidied", { bot, count: tidy.count });
  return (
    <div className="flex justify-start">
      <div className="flex min-w-0 max-w-full items-start gap-2 rounded-lg border border-transparent px-3 py-1.5 text-[13px] text-ink-secondary">
        <span className="inline-flex h-[1.5em] shrink-0 items-center"><Brain size={13} /></span>
        <span className="min-w-0 max-w-[480px] break-keep leading-[1.5]">
          {undone ? t("chat.memoryTidyUndone") : <><button type="button" className="inline text-left" onClick={openRow}>{said}</button>{undoable && <> <MemoryCleanUndo onUndo={onUndo} /></>}</>}
        </span>
      </div>
    </div>
  );
}

function MemoryTidySave({ message, bot }: { message: Message; bot: Bot }) {
  const { run, undo } = useMemoryClean(bot.id, bot.messages);
  return <MemoryTidyLine bot={bot.name} tidy={message.tool!.tidy!} run={run} onUndo={() => void undo(message.tool!.tidy!.runId)} />;
}

export function MemoryCleanSave({ message, bot }: { message: Message; bot: Bot }) {
  return message.tool?.tidy ? <MemoryTidySave message={message} bot={bot} /> : <MemorySaveChip summary={message.tool?.spoken ?? ""} lines={message.tool?.lines} at={message.at} />;
}
