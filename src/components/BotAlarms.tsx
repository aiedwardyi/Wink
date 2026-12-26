import { ChevronDown, Plus, Trash2 } from "lucide-react";
import { useRef, useState } from "react";

import { cn } from "@/lib/cn";
import { localeTag, useI18n, type Translate } from "@/lib/i18n";
import type { Routine } from "@/lib/routines";
import { formatTime } from "@/state/store";
import { DETAILS_BOX, DETAILS_INPUT, DETAILS_ROW } from "./BotDetailsRows";
import { Fold } from "./Fold";

const problems = {
  missing: "bot.githubMissing", signin: "bot.githubSignin", slow: "bot.githubSlow",
  unread: "bot.githubUnread", device: "bot.githubDevice", elsewhere: "bot.githubElsewhere",
} as const;
const triggers = { opened: "bot.prOpened", checks: "bot.prChecks", comment: "bot.prComment" } as const;
const starts = ["daily", "opened", "checks", "comment"] as const;
type Create = (input: Pick<Routine, "name" | "prompt" | "schedule">) => Promise<void>;

function RoutineForm({ create, close }: { create: Create; close: () => void }) {
  const { t } = useI18n();
  const [start, setStart] = useState<(typeof starts)[number]>("daily");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  return (
    <form className="mt-3 space-y-2 border-t border-hairline/40 pt-3 text-[13px]" onSubmit={async e => {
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
      <label className="block text-ink-secondary">
        {t("bot.routineStart")}
        <select className={cn(DETAILS_INPUT, "mt-1")} value={start} onChange={e => setStart(starts.find(each => each === e.target.value) ?? "daily")}>
          <option value="daily">{t("bot.alarmsEveryDay")}</option>
          {Object.entries(triggers).map(([event, label]) => <option key={event} value={event}>{t(label)}</option>)}
        </select>
      </label>
      {start === "daily"
        ? <input name="time" type="time" required className={DETAILS_INPUT} defaultValue="09:00" aria-label={t("bot.alarmsEveryDay")} />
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
  const [hour, minute] = schedule.time.split(":").map(Number);
  const time = formatTime(new Date(2026, 0, 4, hour, minute).getTime(), tag);
  if (schedule.weekdays.length === 7) return `${t("bot.alarmsEveryDay")} ${time}`;
  // 2026-01-04 is a Sunday, so day n of the week is the 4th plus n
  const days = [...schedule.weekdays].sort((a, b) => a - b).map((day) => new Date(2026, 0, 4 + day).toLocaleDateString(tag, { weekday: "short" }));
  return `${days.join(", ")} ${time}`;
}

/** A bot's routines, behind one Alarms line. Its own wake_me wakes are not alarms. */
export function BotAlarms({ routines: all, onDelete, onCreate }: { routines: Routine[]; onDelete: (routineId: string) => Promise<unknown> | void; onCreate?: Create }) {
  const { t, locale } = useI18n();
  const [open, setOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  // a second DELETE for an id already gone fails and shows an error toast
  const deleting = useRef(new Set<string>());
  const routines = all.filter((routine) => !routine.wake);
  if (!routines.length && !onCreate) return null;
  const tag = localeTag(locale);
  return (
    <div className={DETAILS_BOX}>
      <div className={DETAILS_ROW}>
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="relative flex w-full items-center gap-2 text-left [@media(pointer:coarse)]:after:absolute [@media(pointer:coarse)]:after:-inset-y-3 [@media(pointer:coarse)]:after:inset-x-0">
          <span className="flex-1 text-[14px] font-medium text-ink">{t("bot.alarms")}</span>
          <span className="text-[12px] text-ink-secondary">{routines.length}</span>
          <ChevronDown size={16} className={cn("shrink-0 text-ink-secondary transition-transform motion-reduce:transition-none", open && "rotate-180")} />
        </button>
        <Fold open={open}>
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
