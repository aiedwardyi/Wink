import { useEffect, useRef, useState } from "react";
import { ImagePlus, Loader2, Trash2 } from "lucide-react";

import type { Bot } from "@/state/store";
import { imageAttachmentFromFile } from "@/lib/composer-attachments";
import { cn } from "@/lib/cn";
import { useI18n, type MessageKey } from "@/lib/i18n";
import {
  DEFAULT_MAUS_COLOR,
  MAUS_COLORS,
  MAUS_COLOR_NAMES,
  type MausMotion,
  type MausState,
} from "@/lib/mascot";
import { showAvatarFormatsHint } from "@/lib/friends-chrome";
import {
  BOT_AVATAR_LABELS,
  BOT_AVATAR_PICKER_ORDER,
  botAvatarUrlFromStoredPath,
  isBotAvatarId,
  resolveBotAvatarChoice,
  type BotAvatarChoice,
} from "../../shared/bot-avatar";
import { BotAvatar } from "./Avatar";

type AvatarPatch = Partial<
  Pick<Bot, "avatarCrop" | "avatarUrl" | "color" | "mascotExpression" | "mascotStyle">
>;

const pendingPhotos = new Map<string, { select: boolean; pickedAvatar: BotAvatarChoice | null; url: Bot["avatarUrl"] }>();

const AVATAR_LABEL_KEYS: Partial<Record<BotAvatarChoice, MessageKey>> = {
  "icon-36": "bot.avatarCalm",
  "icon-37": "bot.avatarCode",
  "icon-38": "bot.avatarResearch",
  "icon-39": "bot.avatarDesign",
  "icon-40": "bot.avatarOps",
  "icon-41": "bot.avatarWriting",
  "icon-42": "bot.avatarData",
  "icon-43": "bot.avatarReview",
  "icon-44": "bot.avatarChat",
  "icon-45": "bot.avatarClaude",
  "icon-46": "bot.avatarCodex",
  "icon-47": "bot.avatarGemini",
  "icon-48": "bot.avatarGrok",
  "icon-49": "bot.avatarMuse",
  "icon-50": "bot.avatarGeometric",
  "icon-51": "bot.avatarInk",
  "icon-52": "bot.avatarWarp",
  "icon-53": "bot.avatarNeon",
  "icon-54": "bot.avatarArcade",
  "icon-55": "bot.avatarGold",
  "icon-56": "bot.avatarCircuit",
  "icon-57": "bot.avatarGlass",
  "icon-58": "bot.avatarSakura",
  "icon-59": "bot.avatarOrangePlanet",
  "icon-60": "bot.avatarBluePlanet",
  "icon-61": "bot.avatarGreenPlanet",
  "icon-62": "bot.avatarMoon",
  "icon-63": "bot.avatarVioletPlanet",
  "icon-64": "bot.avatarOrangeHelmet",
  "icon-65": "bot.avatarBlueHelmet",
  "icon-66": "bot.avatarGreenHelmet",
  "icon-67": "bot.avatarSilverHelmet",
  "icon-68": "bot.avatarVioletHelmet",
};

export function BotProfileAvatarCard({
  bot,
  activeState,
  mascotMotion,
  onPatch,
}: {
  bot: Bot;
  activeState: MausState;
  mascotMotion: { kind: Exclude<MausMotion, "none">; nonce: number } | null;
  onPatch: (patch: AvatarPatch) => void;
}) {
  const { t } = useI18n();
  const fileRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [rejected, setRejected] = useState(false);
  const crop = bot.avatarCrop ?? "mascot";
  const selectedAvatar = resolveBotAvatarChoice(bot.mascotStyle, bot.color);
  const pickedAvatar = crop === "mascot" ? selectedAvatar : null;
  const pickerButtonRefs = useRef<Partial<Record<BotAvatarChoice, HTMLButtonElement | null>>>({});
  const chooseMascot = (patch: AvatarPatch) => {
    const photo = pendingPhotos.get(bot.id);
    if (photo) photo.select = false;
    onPatch(patch);
  };

  useEffect(() => {
    const photo = pendingPhotos.get(bot.id);
    if (photo && (photo.url ?? null) !== (bot.avatarUrl ?? null)) pendingPhotos.delete(bot.id);
    else if (photo && photo.pickedAvatar !== pickedAvatar) photo.select = false;
  }, [bot.id, bot.avatarUrl, pickedAvatar]);

  useEffect(() => {
    if (!pickedAvatar) return;
    const button = pickerButtonRefs.current[pickedAvatar];
    button?.scrollIntoView?.({ block: "nearest" });
  }, [pickedAvatar]);

  const upload = async (file: File | undefined) => {
    if (!file) return;
    const photo = { select: true, pickedAvatar, url: bot.avatarUrl };
    pendingPhotos.set(bot.id, photo);
    setUploading(true);
    setError(null);
    setRejected(false);
    try {
      const saved = await imageAttachmentFromFile(file);
      if (!saved) {
        setRejected(true);
        throw new Error(t("bot.avatarWrongType"));
      }
      const avatarUrl = botAvatarUrlFromStoredPath(saved.path);
      if (!avatarUrl) throw new Error(t("bot.avatarUnusable"));
      if (pendingPhotos.get(bot.id) !== photo) return;
      onPatch(photo.select ? { avatarUrl, avatarCrop: crop === "mascot" ? "circle" : crop } : { avatarUrl });
    } catch (uploadError) {
      setError(uploadError instanceof Error ? uploadError.message : String(uploadError));
    } finally {
      if (pendingPhotos.get(bot.id) === photo) pendingPhotos.delete(bot.id);
      setUploading(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  };

  const removeImage = () => {
    pendingPhotos.delete(bot.id);
    setError(null);
    onPatch({ avatarUrl: null, avatarCrop: "mascot" });
  };

  return (
    <div className="overflow-hidden rounded-xl border border-hairline/40 bg-card">
      <div className="flex items-center justify-between border-b border-hairline/40 px-3 py-2.5">
        <span className="rounded-lg bg-control px-3 py-1.5 text-[14px] font-medium text-ink">{t("bot.avatar")}</span>
        <button
          onClick={() =>
            chooseMascot({
              avatarCrop: "mascot",
              color: DEFAULT_MAUS_COLOR,
              mascotExpression: null,
              mascotStyle: "icon-31",
            })
          }
          className="rounded-md px-2 py-1.5 text-[13px] text-ink-secondary hover:bg-control hover:text-ink"
        >
          {t("bot.resetMascot")}
        </button>
      </div>

      <div className="p-3">
        <div className="flex justify-center py-3">
          <BotAvatar
            bot={bot}
            state={activeState}
            size={112}
            motion={mascotMotion?.kind ?? "none"}
            motionKey={mascotMotion?.nonce ?? 0}
          />
        </div>

        <div className="mt-2 flex gap-2">
          <input
            ref={fileRef}
            type="file"
            accept="image/png,image/jpeg,image/gif,image/webp"
            className="sr-only"
            onChange={(event) => void upload(event.target.files?.[0])}
          />
          <button
            type="button"
            onClick={() => fileRef.current?.click()}
            disabled={uploading}
            className="flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-control px-3 py-2 text-[13px] text-ink hover:bg-raised-hover disabled:opacity-50"
          >
            {uploading ? <Loader2 size={14} className="animate-spin" /> : <ImagePlus size={14} />}
            {t("bot.uploadImage")}
          </button>
          {bot.avatarUrl && (
            <button
              type="button"
              onClick={removeImage}
              disabled={uploading}
              aria-label={t("bot.removeAvatar")}
              title={t("bot.removeAvatarTitle")}
              className="flex size-10 items-center justify-center rounded-lg text-ink-secondary hover:bg-control hover:text-danger disabled:opacity-50"
            >
              <Trash2 size={14} />
            </button>
          )}
        </div>
        {(showAvatarFormatsHint() || rejected) && <div className="mt-1.5 text-[11.5px] text-ink-secondary">{t("bot.avatarFormats")}</div>}

        <div className="mb-2 mt-4 text-[12px] font-medium uppercase tracking-[0.08em] text-ink-secondary">
          {t("bot.avatarStyle")}
        </div>
        <div className="max-h-[280px] overflow-y-auto rounded-lg border border-hairline/40 bg-inset p-2">
          <div className="grid grid-cols-4 gap-2">
            {BOT_AVATAR_PICKER_ORDER.map((choice) => {
              const labelKey = AVATAR_LABEL_KEYS[choice];
              const label = labelKey ? t(labelKey) : BOT_AVATAR_LABELS[choice];
              return (
                <button
                  key={choice}
                  type="button"
                  ref={(element) => {
                    pickerButtonRefs.current[choice] = element;
                  }}
                  aria-pressed={pickedAvatar === choice}
                  onClick={() => chooseMascot(crop === "mascot" ? { mascotStyle: choice } : { mascotStyle: choice, avatarCrop: "mascot" })}
                  className={cn(
                    "flex h-[68px] min-w-0 items-center justify-center rounded-lg bg-card hover:bg-control focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-border",
                    pickedAvatar === choice && "ring-2 ring-accent-border",
                  )}
                  title={label}
                  aria-label={t("bot.useAvatar", { label })}
                >
                  <BotAvatar
                    bot={{ name: label, color: bot.color, mascotStyle: choice, avatarCrop: "mascot" }}
                    size={52}
                    animated={false}
                    label={label}
                  />
                </button>
              );
            })}
          </div>
        </div>

        {crop === "mascot" && (
          <>
            {isBotAvatarId(selectedAvatar) ? (
              <div className="mt-3 text-[11.5px] text-ink-secondary">{t("bot.packColors")}</div>
            ) : (
              <>
                <div className="mb-2 mt-4 text-[12px] font-medium uppercase tracking-[0.08em] text-ink-secondary">
                  {t("bot.avatarColor")}
                </div>
                <div className="flex flex-wrap gap-2.5">
                  {MAUS_COLOR_NAMES.map((color) => (
                    <button
                      key={color}
                      type="button"
                      aria-pressed={bot.color === color}
                      onClick={() => onPatch({ color })}
                      className={cn(
                        "size-10 rounded-full border-2 transition-transform hover:scale-110",
                        color === "white" ? "border-hairline/70" : "border-transparent",
                        bot.color === color && "ring-2 ring-accent-border ring-offset-2 ring-offset-card",
                      )}
                      style={{ backgroundColor: MAUS_COLORS[color] }}
                      title={color}
                      aria-label={t("bot.useColor", { color })}
                    />
                  ))}
                </div>
              </>
            )}
          </>
        )}

        {error && <div role="alert" className="mt-3 text-[12px] text-danger">{error}</div>}
      </div>
    </div>
  );
}
