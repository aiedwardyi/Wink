import { useRef, useState, type ReactNode } from "react";
import { Pencil } from "lucide-react";

import { cn } from "@/lib/cn";
import { composerEnterIntent } from "@/lib/composer-enter";
import { useI18n, type MessageKey } from "@/lib/i18n";
import { OWN_NAME_MAX, ownNameProblem, typedRoomName } from "@/lib/team-rooms";
import { api, useStore } from "@/state/store";

import { PersonFace } from "./Avatar";
import { DETAILS_ROW } from "./BotDetailsRows";
import { RenameActions } from "./RenameActions";

export function RoomOwnName({ name, fallback = "", below, compact = false, online, imageUrl }: { name: string; fallback?: string; below?: ReactNode; compact?: boolean; online?: boolean; imageUrl?: string }) {
  const { t } = useI18n();
  const { state, dispatch } = useStore();
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<MessageKey | null>(null);
  const composing = useRef(false);
  const ended = useRef(0);
  const save = async () => {
    if (saving || composing.current) return;
    const name = typedRoomName(value);
    const problem = ownNameProblem(name);
    setError(problem);
    if (problem) return;
    setSaving(true);
    try {
      dispatch({ type: "configStatus", config: await api("/api/config", { method: "PUT", body: JSON.stringify({ profile: { name } }) }) });
      setEditing(false);
    } catch {
      setError("settings.profile.saveError");
    } finally {
      setSaving(false);
    }
  };
  const body = (
    <>
      <div className={cn("flex min-w-0 items-center gap-2.5", compact && "min-h-[36px] px-3 py-1")}>
        <PersonFace name={name} imageUrl={imageUrl} online={online} />
        {editing ? (
          <>
            <input
              autoFocus
              aria-label={t("settings.profile.nameLabel")}
              value={value}
              disabled={saving}
              onChange={(event) => setValue(event.target.value)}
              onCompositionStart={() => { composing.current = true; ended.current = 0; }}
              onCompositionEnd={() => { composing.current = false; ended.current = Date.now(); }}
              onKeyDown={(event) => {
                if (composerEnterIntent(event, { composing: composing.current, justEnded: Date.now() - ended.current < 50 }) !== "send") return;
                event.preventDefault();
                void save();
              }}
              className="min-w-0 flex-1 rounded-md border border-hairline/40 bg-inset px-2 py-1 text-[14px] text-ink outline-none focus:border-accent"
            />
            <RenameActions disabled={saving} onSave={() => void save()} onCancel={() => { setEditing(false); setError(null); }} />
          </>
        ) : (
          <>
            <span className="flex min-w-0 flex-1 items-center gap-1.5">
              <span className={cn("min-w-0 truncate text-ink", compact ? "text-[13.5px] font-medium" : "text-[14px]")}>{name || fallback}</span>
              <span className="shrink-0 text-[12px] text-ink-secondary">{t("chat.you")}</span>
              {compact && (
                <button
                  type="button"
                  aria-label={t("teamRoom.renameSelf")}
                  onClick={() => { composing.current = false; setValue(state.config?.profile?.name ?? name); setEditing(true); }}
                  className="flex size-6 shrink-0 items-center justify-center rounded-md text-ink-secondary hover:bg-control hover:text-ink md:opacity-0 md:group-hover/row:opacity-100 md:group-focus-within/row:opacity-100 focus-visible:opacity-100"
                >
                  <Pencil size={12.5} />
                </button>
              )}
            </span>
            {!compact && (
              <button
                type="button"
                aria-label={t("teamRoom.renameSelf")}
                onClick={() => { composing.current = false; setValue(state.config?.profile?.name ?? name); setEditing(true); }}
                className="-mr-2 flex size-7 shrink-0 items-center justify-center rounded-md text-ink-secondary hover:bg-control hover:text-ink"
              >
                <Pencil size={13} />
              </button>
            )}
          </>
        )}
      </div>
      {editing && <p className={cn("mt-1 text-[12px] text-ink-secondary", compact && "px-3 pb-1")}>{t("teamRoom.nameEverywhere")}</p>}
      {error && <p role="alert" className={cn("mt-1 text-[12px] text-danger", compact && "px-3 pb-1")}>{t(error, { max: OWN_NAME_MAX })}</p>}
      {below}
    </>
  );
  if (compact) {
    return (
      <li data-member="person" className="group/row">
        {body}
      </li>
    );
  }
  return <li className={`${DETAILS_ROW} py-2`}>{body}</li>;
}
