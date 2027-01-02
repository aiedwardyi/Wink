import { useRef, useState, type ReactNode } from "react";
import { Pencil } from "lucide-react";

import { useSavedField } from "@/lib/saved-field";
import { cn } from "@/lib/cn";
import { composerEnterIntent, isImeKey } from "@/lib/composer-enter";
import { useI18n, type MessageKey } from "@/lib/i18n";
import { OWN_NAME_MAX, ownNameProblem, typedRoomName } from "@/lib/team-rooms";
import { api, useStore } from "@/state/store";

import { PersonFace } from "./Avatar";
import { DETAILS_ROW } from "./BotDetailsRows";
import { RenameActions } from "./RenameActions";

export function RoomOwnName({ name, fallback = "", below, compact = false, online, imageUrl, toggleId }: { name: string; fallback?: string; below?: ReactNode; compact?: boolean; online?: boolean; imageUrl?: string; toggleId?: string }) {
  const { t } = useI18n();
  const { state, dispatch } = useStore(["config"]);
  const [editing, setEditing] = useState(false);
  const profile = state.config?.profile;
  const submitted = useSavedField(`profile:name:${profile?.email ?? ""}`);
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
    const done = submitted.begin();
    if (!done) return;
    submitted.change(value);
    const saved = submitted.receipt();
    setSaving(true);
    try {
      dispatch({ type: "configStatus", config: await api("/api/config", { method: "PUT", body: JSON.stringify({ profile: { name } }) }) });
      saved(() => setEditing(false));
    } catch {
      submitted.setError(t("settings.profile.saveError"));
    } finally {
      done();
      setSaving(false);
    }
  };
  const cancel = () => {
    submitted.change(null);
    setEditing(false);
    setError(null);
  };
  const message = error ? t(error, { max: OWN_NAME_MAX }) : editing && submitted.error;
  const face = <PersonFace name={name} imageUrl={imageUrl} online={online} size={compact ? 22 : 24} />;
  const body = (
    <>
      <div className={cn("flex min-w-0 items-center", compact ? "gap-[9px]" : "gap-2.5")}>
        {toggleId && !editing ? <label htmlFor={toggleId} className="flex shrink-0">{face}</label> : face}
        {editing ? (
          <>
            <input
              autoFocus
              aria-label={t("settings.profile.nameLabel")}
              value={value}
              disabled={saving}
              onChange={(event) => { setValue(event.target.value); if (submitted.draft !== null) submitted.change(event.target.value); }}
              onCompositionStart={() => { composing.current = true; ended.current = 0; }}
              onCompositionEnd={() => { composing.current = false; ended.current = Date.now(); }}
              onKeyDown={(event) => {
                if (event.key === "Escape" && !isImeKey(event.nativeEvent)) {
                  event.preventDefault();
                  return cancel();
                }
                if (composerEnterIntent(event, { composing: composing.current, justEnded: Date.now() - ended.current < 50 }) !== "send") return;
                event.preventDefault();
                void save();
              }}
              className="min-w-0 flex-1 rounded-md border border-hairline/40 bg-inset px-2 py-1 text-[14px] text-ink outline-none focus:border-accent"
            />
            <RenameActions disabled={saving} onSave={() => void save()} onCancel={cancel} />
          </>
        ) : (
          <>
            <span className="flex min-w-0 flex-1 items-center gap-1.5">
              <span className={cn("min-w-0 truncate text-ink", compact ? "font-medium" : "text-[14px]")}>{name || fallback}</span>
              <span className={cn("shrink-0", compact ? "text-(--member-dim)" : "text-[12px] text-ink-secondary")}>{t("chat.you")}</span>
              {compact && (
                <button
                  type="button"
                  aria-label={t("teamRoom.renameSelf")}
                  onClick={() => { composing.current = false; setValue(submitted.draft ?? state.config?.profile?.name ?? name); setEditing(true); }}
                  className="relative z-1 -ml-1.5 flex size-6 shrink-0 items-center justify-center rounded-md text-(--member-dim) hover:bg-control hover:text-ink"
                >
                  <Pencil size={12} />
                </button>
              )}
            </span>
            {!compact && (
              <button
                type="button"
                aria-label={t("teamRoom.renameSelf")}
                onClick={() => { composing.current = false; setValue(submitted.draft ?? state.config?.profile?.name ?? name); setEditing(true); }}
                className="-mr-2 flex size-7 shrink-0 items-center justify-center rounded-md text-ink-secondary hover:bg-control hover:text-ink"
              >
                <Pencil size={13} />
              </button>
            )}
          </>
        )}
      </div>
      {editing && <p className={cn("mt-1 text-[12px] text-ink-secondary", compact && "pb-1 pl-[31px]")}>{t("teamRoom.nameEverywhere")}</p>}
      {message && <p role="alert" className={cn("mt-1 text-[12px] text-danger", compact && "pb-1 pl-[31px]")}>{message}</p>}
      {below}
    </>
  );
  if (compact) {
    return <div className="min-w-0 flex-1">{body}</div>;
  }
  return <li className={`${DETAILS_ROW} py-2`}>{body}</li>;
}
