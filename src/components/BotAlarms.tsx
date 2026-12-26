import { ChevronDown, Plus, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { cn } from "@/lib/cn";
import { localeTag, useI18n, type Translate } from "@/lib/i18n";
import { readTime } from "@/lib/read-time";
import { revealOnOpen } from "@/lib/reveal-on-open";
import { dayNames, intervalText, type Routine } from "@/lib/routines";
import { triggers } from "@/lib/webhook-message";
import { formatTime } from "@/state/store";
import { DETAILS_BOX, DETAILS_INPUT, DETAILS_ROW } from "./BotDetailsRows";
import { Fold } from "./Fold";
import { isTouchPrimary } from "./MessageMenu";
import { AccountPicker } from "./UsageAccounts";

const problems = {
  missing: "bot.githubMissing", signin: "bot.githubSignin", slow: "bot.githubSlow",
  unread: "bot.githubUnread", device: "bot.githubDevice", elsewhere: "bot.githubElsewhere",
} as const;
const starts = ["daily", "opened", "checks", "comment"] as const;
const quarters = Array.from({ length: 96 }, (_, i) => [Math.floor(i / 4), i % 4 * 15].map(part => String(part).padStart(2, "0")).join(":"));
const LIST_FIELD = cn(DETAILS_INPUT, "leading-[19px] [@media(pointer:coarse)]:h-auto");
type Create = (input: Pick<Routine, "name" | "prompt" | "schedule">) => Promise<void>;

function clock(time: string, tag: string) {
  const [hour, minute] = time.split(":").map(Number);
  return formatTime(new Date(2026, 0, 4, hour, minute).getTime(), tag);
}

function TimeField({ label }: { label: string }) {
  const { locale } = useI18n();
  const tag = localeTag(locale);
  const [time, setTime] = useState("09:00");
  if (isTouchPrimary()) return (
    <div className={cn(LIST_FIELD, "relative flex items-center justify-between focus-within:border-hairline")}>
      {/* the phone's own wheel can clear the time */}
      <span aria-hidden="true">{time ? clock(time, tag) : "--:--"}</span>
      <ChevronDown size={12} aria-hidden="true" className="shrink-0 text-ink-secondary" />
      <input name="time" type="time" required value={time} onChange={e => setTime(e.target.value)} aria-label={label} className="absolute inset-0 size-full opacity-0" />
    </div>
  );
  return (
    <AccountPicker field="combobox" name="time" label={label} viewedId={time} select={setTime} read={readTime}
      accounts={[...new Set([...quarters, time])].sort().map(id => ({ id, name: clock(id, tag) }))} triggerClassName={LIST_FIELD} />
  );
}

function RoutineForm({ create, close }: { create: Create; close: () => void }) {
  const { t } = useI18n();
  const [start, setStart] = useState<(typeof starts)[number]>("daily");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const form = useRef<HTMLFormElement>(null);
  useEffect(() => {
    // while the fold around it still opens there is no room to scroll to; that fold shows it at the end
    if (!form.current?.closest('[data-fold="opening"]')) revealOnOpen(form.current);
  }, [start]);
  return (
    <form ref={form} className="mt-3 scroll-mb-8 scroll-mt-3 space-y-2 border-t border-hairline/40 pt-3 text-[13px]" onSubmit={async e => {
      e.preventDefault();
      if (saving) return;
      const fields = new FormData(e.currentTarget);
      const field = (name: string) => String(fields.get(name) ?? "").trim();
      setSaving(true);
      try {
        await create({
          name: field("name"), prompt: field("prompt"),
          schedule: start === "daily"
            ? { type: "daily", time: field("time"), weekdays: [0, 1, 2, 3, 4, 5, 6] }
            : { type: "github", repo: field("repo"), event: start },
        });
        close();
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
        setSaving(false);
      }
    }}>
      <input name="name" required maxLength={80} className={DETAILS_INPUT} aria-label={t("bot.name")} placeholder={t("bot.name")} />
      <textarea name="prompt" required maxLength={20000} className={DETAILS_INPUT} aria-label={t("bot.description")} placeholder={t("bot.description")} />
      <div className="text-ink-secondary">
        {t("bot.routineStart")}
        <AccountPicker field="combobox" label={t("bot.routineStart")} viewedId={start} select={id => setStart(starts.find(each => each === id) ?? "daily")}
          accounts={starts.map(id => ({ id, name: t(id === "daily" ? "bot.alarmsEveryDay" : triggers[id]) }))}
          className="mt-1" triggerClassName={LIST_FIELD} />
      </div>
      {start === "daily"
        ? <TimeField label={t("bot.alarmsEveryDay")} />
        : <label className="block text-ink-secondary">
            {t("bot.routineRepo")}
            <input name="repo" required maxLength={140} autoCapitalize="none" spellCheck={false} pattern="[a-zA-Z0-9_\-]+/[a-zA-Z0-9_.\-]+" className={cn(DETAILS_INPUT, "mt-1")} placeholder="owner/repository" />
          </label>}
      {(start === "checks" || start === "comment") && <div className="text-ink-secondary">{t("bot.githubOwn")}</div>}
      {error && <div role="alert" className="break-words text-danger">{error}</div>}
      <div className="flex justify-end gap-2">
        <button type="button" disabled={saving} className="rounded-lg px-3 py-2 text-ink-secondary hover:bg-control" onClick={close}>{t("rename.cancel")}</button>
        <button type="submit" disabled={saving} className="rounded-lg bg-control px-4 py-2 font-medium text-ink hover:bg-raised">{t("settings.profile.save")}</button>
      </div>
    </form>
  );
}

function when(schedule: Routine["schedule"], tag: string, t: Translate) {
  if (schedule.type === "github") return `${t(triggers[schedule.event])} · ${schedule.repo}`;
  if (schedule.type === "once") return `${new Date(schedule.at).toLocaleDateString(tag, { month: "short", day: "numeric" })} ${formatTime(schedule.at, tag)}`;
  if (schedule.type === "interval") return intervalText(schedule.minutes, schedule.weekdays, tag, t);
  return `${schedule.weekdays.length === 7 ? t("bot.alarmsEveryDay") : dayNames(schedule.weekdays, tag)} ${clock(schedule.time, tag)}`;
}

/** A bot's routines, behind one Alarms line. Its own wake_me wakes are not alarms. */
export function BotAlarms({ routines: all, onDelete, onCreate }: { routines: Routine[]; onDelete: (routineId: string) => Promise<unknown> | void; onCreate?: Create }) {
  const { t, locale } = useI18n();
  const [open, setOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  // a second DELETE for an id already gone fails and shows an error toast
  const deleting = useRef(new Set<string>());
  const box = useRef<HTMLDivElement>(null);
  const routines = all.filter((routine) => !routine.wake);
  if (!routines.length && !onCreate) return null;
  const tag = localeTag(locale);
  return (
    <div ref={box} className={cn(DETAILS_BOX, "scroll-mb-5 scroll-mt-3")}>
      <div className={DETAILS_ROW}>
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="relative flex w-full items-center gap-2 text-left [@media(pointer:coarse)]:after:absolute [@media(pointer:coarse)]:after:-inset-y-3 [@media(pointer:coarse)]:after:inset-x-0">
          <span className="flex-1 text-[14px] font-medium text-ink">{t("bot.alarms")}</span>
          <span className="text-[12px] text-ink-secondary">{routines.length}</span>
          <ChevronDown size={16} className={cn("shrink-0 text-ink-secondary transition-transform motion-reduce:transition-none", open && "rotate-180")} />
        </button>
        <Fold open={open} onOpened={() => revealOnOpen(box.current)}>
          <ul className="mt-2 space-y-2">
            {routines.map((routine) => (
              <li key={routine.id} data-alarm="" className="group flex min-w-0 items-center gap-2 text-[13px]">
                <div className="min-w-0 flex-1">
                  <div className="truncate text-ink">{routine.name}</div>
                  <div className="break-words text-[12px] text-ink-secondary">
                    {when(routine.schedule, tag, t)}
                    {!routine.enabled && ` · ${t("bot.alarmsPaused")}`}
                  </div>
                  {routine.githubError && <div className="text-[12px] text-danger">{t(problems[routine.githubError])}</div>}
                </div>
                {/* focus reveals it as hover does; touch has no hover, so it always shows there */}
                <button
                  type="button"
                  aria-label={`${t("chrome.delete")} ${routine.name}`}
                  onClick={() => {
                    if (deleting.current.has(routine.id)) return;
                    deleting.current.add(routine.id);
                    void Promise.resolve(onDelete(routine.id)).finally(() => deleting.current.delete(routine.id));
                  }}
                  className="flex size-7 shrink-0 items-center justify-center rounded-md text-ink-secondary opacity-0 hover:bg-raised hover:text-ink focus-visible:opacity-100 group-hover:opacity-100 pointer-coarse:size-9 pointer-coarse:opacity-100"
                >
                  <Trash2 size={14} />
                </button>
              </li>
            ))}
          </ul>
          {onCreate && (adding
            ? <RoutineForm create={onCreate} close={() => setAdding(false)} />
            : <button type="button" className="mt-2 flex items-center gap-1 py-2 text-[13px] font-medium text-ink" onClick={() => setAdding(true)}>
                <Plus size={15} /> {t("bot.addRoutine")}
              </button>)}
        </Fold>
      </div>
    </div>
  );
}
