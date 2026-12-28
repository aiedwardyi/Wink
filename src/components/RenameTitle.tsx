// Double-click a title to rename it in place. Settings still exists for
// the rest of the profile - this is just the fast path for the name.
import { useEffect, useState } from "react";

import { useSavedField } from "@/lib/saved-field";
import { isImeKey } from "@/lib/composer-enter";
import { nextRename } from "@/lib/rename";
import { cn } from "@/lib/cn";
import { BOT_PROFILE_LIMITS } from "../../shared/bot-profile";
import { useI18n } from "@/lib/i18n";

export function RenameTitle({
  value,
  botId,
  onCommit,
  editing: controlledEditing,
  onEditingChange,
  onActivate,
  className,
  inputClassName,
}: {
  value: string;
  botId?: string;
  onCommit: (next: string) => void;
  /** Parent-owned editing state; survives a remount when the parent swaps wrappers. */
  editing?: boolean;
  onEditingChange?: (editing: boolean) => void;
  /** Optional single-click action for locations where the title opens a profile. */
  onActivate?: () => void;
  className?: string;
  inputClassName?: string;
}) {
  const { t } = useI18n();
  const [localEditing, setEditing] = useState(false);
  const editing = controlledEditing ?? localEditing;
  const rename = useSavedField(botId && `bot:${botId}:name`);
  const [draft, setDraft] = useState(rename.draft ?? value);

  useEffect(() => {
    if (!editing) setDraft(rename.draft ?? value);
  }, [value, editing, rename.draft]);

  const setMode = (next: boolean) => {
    setEditing(next);
    onEditingChange?.(next);
  };

  const finish = (save: boolean) => {
    const next = save ? nextRename(value, draft) : null;
    rename.change(next);
    setMode(false);
    if (next) onCommit(next);
    else setDraft(value);
  };

  if (editing) {
    return (
      <input
        autoFocus
        value={draft}
        maxLength={BOT_PROFILE_LIMITS.name}
        aria-label={t("rename.aria")}
        onFocus={(event) => event.currentTarget.select()}
        onChange={(event) => { setDraft(event.target.value); rename.change(event.target.value); }}
        onBlur={() => finish(true)}
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !isImeKey(event.nativeEvent)) {
            event.preventDefault();
            event.stopPropagation();
            finish(true);
          }
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            finish(false);
          }
        }}
        className={cn("min-w-0 bg-transparent text-ink focus:outline-none", inputClassName)}
      />
    );
  }

  const startRename = (event: { preventDefault(): void; stopPropagation(): void }) => {
    event.preventDefault();
    event.stopPropagation();
    setDraft(rename.draft ?? value);
    setMode(true);
  };

  if (onActivate) {
    return (
      <span className="flex min-w-0 items-center gap-0.5">
        <button
          type="button"
          onClick={onActivate}
          aria-label={t("chat.openProfile", { name: value })}
          className={cn("min-w-0 truncate text-left", className)}
          title={t("rename.openProfile")}
        >
          {value}
        </button>
      </span>
    );
  }

  return (
    <span
      className={cn("cursor-text", className)}
      data-tooltip={t("rename.doubleClick")}
      tabIndex={0}
      role="button"
      aria-label={t("rename.named", { name: value })}
      onDoubleClick={startRename}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          startRename(event);
        }
      }}
    >
      {value}
    </span>
  );
}
