import { useSavedField } from "@/lib/saved-field";
import { composerEnterIntent } from "@/lib/composer-enter";
import { fallbackError } from "@/lib/error-text";
import { useEffect, useRef, useState } from "react";
import { api, shownProfile, useStore, type ConfigStatus } from "@/state/store";
import { imageAttachmentFromFile } from "@/lib/composer-attachments";
import { useI18n, type MessageKey } from "@/lib/i18n";
import { showAvatarFormatsHint } from "@/lib/friends-chrome";
import { botAvatarUrlFromStoredPath } from "../../shared/bot-avatar";
import { InitialsAvatar, profileInitials } from "./Avatar";

const drafts = new WeakMap<ReturnType<typeof useStore>["dispatch"], Map<string, string>>();

/** Photo and name. The name persists only when Save is pressed. */
export function ProfileFields() {
  const { t } = useI18n();
  const { state, dispatch } = useStore();
  const fileRef = useRef<HTMLInputElement>(null);
  const composing = useRef(false);
  const compositionEndedAt = useRef(0);
  const shown = shownProfile(state);
  const savedName = shown?.profile?.name ?? "";
  const email = shown?.profile?.email ?? "";
  const submitted = useSavedField(`profile:name:${email}`);
  const currentName = drafts.get(dispatch)?.get(email) ?? submitted.draft ?? savedName;
  const [name, setName] = useState(currentName);
  const [previous, setPrevious] = useState({ email, savedName });
  const [saving, setSaving] = useState(false);
  const [photoError, setPhotoError] = useState("");
  const error = photoError || submitted.error;
  const [rejected, setRejected] = useState(false);
  const avatarUrl = shown?.profile?.avatarUrl;
  // Null until the first config answer or a cached profile: a placeholder, never an empty name or a "?" photo.
  const loaded = shown !== null;
  // Synced during render, not in an effect, so the frame the profile arrives already has the name.
  if (previous.email !== email || previous.savedName !== savedName) {
    setPrevious({ email, savedName });
    if (previous.email !== email) setName(currentName);
    else if (name === previous.savedName || name.trim() === savedName) setName(savedName);
  }
  useEffect(() => {
    const names = drafts.get(dispatch) ?? new Map<string, string>();
    if (name && name !== savedName && submitted.draft === null) names.set(email, name);
    else names.delete(email);
    drafts.set(dispatch, names);
  }, [dispatch, email, name, savedName, submitted.draft]);

  const send = async (request: () => Promise<ConfigStatus>, fallback: MessageKey, saved?: () => void) => {
    if (saving) return;
    setSaving(true);
    setPhotoError("");
    try {
      dispatch({ type: "configStatus", config: await request() });
      saved?.();
    } catch (cause) {
      const message = fallbackError(cause, t(fallback));
      if (saved) submitted.setError(message);
      else setPhotoError(message);
    } finally {
      setSaving(false);
    }
  };

  const put = (profile: () => Promise<{ name?: string; avatarUrl?: string }>, fallback: MessageKey, saved?: () => void) =>
    send(
      async () =>
        api("/api/config", {
          method: "PUT",
          body: JSON.stringify({ profile: await profile() }),
        }),
      fallback,
      saved,
    );

  // A blank Save with no stored name would mark the name cleared and block the Google fill.
  const save = () => {
    if (saving || (!name.trim() && !savedName.trim())) return;
    const done = submitted.begin();
    if (!done) return;
    submitted.change(name);
    return put(async () => ({ name: name.trim() }), "settings.profile.saveError", submitted.receipt()).finally(done);
  };

  const changePhoto = async (file: File | undefined) => {
    if (!file) return;
    setRejected(false);
    await put(async () => {
      const saved = await imageAttachmentFromFile(file);
      if (!saved) {
        setRejected(true);
        throw new Error(t("bot.avatarWrongType"));
      }
      const avatarUrl = botAvatarUrlFromStoredPath(saved.path);
      if (!avatarUrl) throw new Error(t("bot.avatarUnusable"));
      return { avatarUrl };
    }, "settings.profile.photoError");
    if (fileRef.current) fileRef.current.value = "";
  };

  const googlePhoto = () =>
    send(
      () =>
        api("/api/profile/google-photo", { method: "POST" }).catch(() => {
          throw new Error(t("settings.profile.photoError"));
        }),
      "settings.profile.photoError",
    );

  const inputClass =
    "w-full md:max-w-xs rounded-lg border border-hairline/40 bg-inset px-3 py-1.5 text-[14px] text-ink placeholder:text-ink-secondary focus:border-hairline focus:outline-none disabled:cursor-wait disabled:opacity-50";
  const buttonClass =
    "whitespace-nowrap rounded-lg border border-hairline/40 px-3 py-1.5 text-[13px] text-ink hover:bg-control disabled:cursor-wait disabled:opacity-50";
  const quietButtonClass =
    "whitespace-nowrap rounded-lg px-2 py-1.5 text-[13px] text-ink-secondary hover:bg-control hover:text-ink disabled:cursor-wait disabled:opacity-50";
  return (
    <div className="flex flex-col gap-2">
      <input
        ref={fileRef}
        type="file"
        accept="image/png,image/jpeg,image/gif,image/webp"
        className="sr-only"
        tabIndex={-1}
        aria-hidden="true"
        onChange={(event) => void changePhoto(event.target.files?.[0])}
      />
      <div className="flex items-center gap-4 max-md:flex-col max-md:gap-3">
        <InitialsAvatar initials={profileInitials(shown?.profile)} imageUrl={avatarUrl} size={56} pending={!loaded} />
        <div className="flex min-w-0 flex-1 flex-col gap-1.5 max-md:w-full max-md:flex-col-reverse max-md:gap-3">
          <div className="flex items-center gap-2">
            <label htmlFor="settings-profile-name" className="sr-only">{t("settings.profile.nameLabel")}</label>
            <input
              id="settings-profile-name"
              value={name}
              onChange={(e) => { setName(e.target.value); if (submitted.draft !== null) submitted.change(e.target.value || null); }}
              onCompositionStart={() => { composing.current = true; compositionEndedAt.current = 0; }}
              onCompositionEnd={() => { composing.current = false; compositionEndedAt.current = Date.now(); }}
              onKeyDown={(e) => {
                if (composerEnterIntent(e, { composing: composing.current, justEnded: Date.now() - compositionEndedAt.current < 50 }) !== "send") return;
                e.preventDefault();
                void save();
              }}
              placeholder={loaded ? t("settings.profile.namePlaceholder") : undefined}
              disabled={saving || !loaded}
              className={`min-w-0 flex-1 ${inputClass} ${loaded ? "" : "animate-pulse motion-reduce:animate-none"}`}
            />
            <button
              type="button"
              onClick={() => void save()}
              disabled={saving || !loaded}
              aria-label={t("settings.profile.saveAria")}
              className={`self-start ${buttonClass}`}
            >
              {t("settings.profile.save")}
            </button>
          </div>
          <div className="flex flex-wrap items-center gap-1 max-md:justify-center">
            <button type="button" onClick={() => fileRef.current?.click()} disabled={saving || !loaded} className={buttonClass}>
              {t("settings.profile.changePhoto")}
            </button>
            {state.config?.profile?.googlePhoto ? (
              <button type="button" onClick={() => void googlePhoto()} disabled={saving} className={quietButtonClass}>
                {t("settings.profile.googlePhoto")}
              </button>
            ) : null}
            {avatarUrl ? (
              <button
                type="button"
                onClick={() => void put(async () => ({ avatarUrl: "" }), "settings.profile.photoError")}
                disabled={saving}
                className={quietButtonClass}
              >
                {t("settings.profile.removePhoto")}
              </button>
            ) : null}
          </div>
        </div>
      </div>
      {(showAvatarFormatsHint() || rejected) && <p className="text-[11.5px] text-ink-secondary">{t("bot.avatarFormats")}</p>}
      {error ? <p role="alert" className="text-[12px] text-danger">{error}</p> : null}
    </div>
  );
}
