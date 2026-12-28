// Bot avatar — cute mascot styles, wrapped in the historical MausAvatar
// API so call sites keep compiling. Motion is blink + soft idle eyes only;
// expression / pointer props are still accepted and ignored.
import { User } from "lucide-react";
import { isRoomBotPicture } from "../../shared/room-portrait";
import {
  forwardRef,
  memo,
  useEffect,
  useId,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
} from "react";
import { avatarRound, subscribeAvatarRound } from "@/lib/avatar-keep";
import { useI18n } from "@/lib/i18n";
import { DEFAULT_MAUS_COLOR, type MausColor, type MausMotion, type MausState } from "@/lib/mascot";
import { mascotLayerMarkup, mascotSvgMarkup, scopeMascotSvgIds } from "@/lib/mascot-art";
import {
  botAvatarAssetPath,
  botAvatarProfile,
  isBotAvatarId,
  resolveMascotStyle,
  type BotAvatarChoice,
  type BotAvatarId,
  type BotAvatarCrop,
  type MascotStyle,
} from "../../shared/bot-avatar";
import { OrbitRingFrame, workingRingStyle } from "./OrbitRing";

export type MausAvatarHandle = {
  blink: () => void;
  spin: (durationMs?: number) => void;
  setExpression: (index: number) => void;
};

export type MausAvatarProps = {
  color: MausColor;
  mascotStyle?: MascotStyle | string | null;
  state?: MausState;
  expression?: number;
  size?: number;
  label?: string;
  motion?: MausMotion;
  motionKey?: number;
  turn?: number;
  gaze?: { x?: number; y?: number };
  spring?: number;
  eyeScale?: number;
  showMouth?: boolean;
  mouthStroke?: number;
  forward?: boolean;
  lookAround?: number;
  trackPointer?: boolean;
  animated?: boolean;
  eyeSpacing?: number;
  faceX?: number;
  faceY?: number;
  faceScale?: number;
};

function motionDelay(style: string, color: string): { idle: string; blink: string } {
  let n = 0;
  const key = `${style}:${color}`;
  for (let i = 0; i < key.length; i++) n = (n * 33 + key.charCodeAt(i)) >>> 0;
  return { idle: `${(n % 80) / 10}s`, blink: `${((n >> 3) % 54) / 10}s` };
}

function MausAvatarComponent(
  { color, mascotStyle, size = 44, label, animated, motion }: MausAvatarProps,
  ref: React.Ref<MausAvatarHandle>,
) {
  const reactId = useId();
  const rootRef = useRef<HTMLSpanElement>(null);
  const nudgeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const nudgeEnd = useRef<(() => void) | null>(null);

  useEffect(() => () => {
    if (nudgeTimer.current) clearTimeout(nudgeTimer.current);
  }, []);

  useImperativeHandle(ref, () => ({
    blink: () => {
      const el = rootRef.current;
      if (!el) return;
      const finish = () => {
        el.classList.remove("mascot-avatar--nudge");
        if (nudgeEnd.current) {
          el.removeEventListener("animationend", nudgeEnd.current);
          nudgeEnd.current = null;
        }
        if (nudgeTimer.current) {
          clearTimeout(nudgeTimer.current);
          nudgeTimer.current = null;
        }
      };
      finish();
      void el.offsetWidth;
      el.classList.add("mascot-avatar--nudge");
      nudgeEnd.current = finish;
      el.addEventListener("animationend", finish);
      nudgeTimer.current = setTimeout(finish, 220);
    },
    spin: () => {},
    setExpression: () => {},
  }));

  const { t } = useI18n();
  const style = resolveMascotStyle(mascotStyle, color);
  const markup = useMemo(
    () => mascotLayerMarkup(scopeMascotSvgIds(mascotSvgMarkup(style, color), reactId)),
    [style, color, reactId],
  );
  const delay = motionDelay(style, color);
  const still = animated === false || motion === "none";
  return (
    <span
      ref={rootRef}
      className={`mascot-avatar inline-flex shrink-0${still ? " mascot-avatar--still" : ""}`}
      role="img"
      aria-label={label ?? t("avatar.mascot", { style })}
      style={
        {
          width: size,
          height: size,
          "--mascot-idle-delay": delay.idle,
          "--mascot-blink-delay": delay.blink,
        } as CSSProperties
      }
      dangerouslySetInnerHTML={{ __html: markup }}
    />
  );
}

export const MausAvatar = memo(forwardRef(MausAvatarComponent));

export type BotAvatarProps = Omit<MausAvatarProps, "color" | "mascotStyle"> & {
  bot: {
    name?: string;
    color: MausColor;
    mascotStyle?: BotAvatarChoice | string | null;
    avatarUrl?: string | null;
    avatarCrop?: BotAvatarCrop;
    /** a room bot's picture from another PC: a teammate's bot's small copy, or this PC's address for a host bot's */
    portrait?: string;
  };
  /** Working-row only. Other call sites leave this off. "still" keeps the ring, unturned, under less motion. */
  orbitRing?: boolean | "still";
};

const useAvatarRound = () => useSyncExternalStore(subscribeAvatarRound, avatarRound, avatarRound);

/** Wink logo by color family, for a bot with no stored pick or a lost image. */
function winkFallback(color: string | null | undefined): BotAvatarId {
  switch (color) {
    case "red":
    case "orange":
    case "yellow":
    case "pink":
    case "coral":
      return "icon-34";
    case "green":
    case "teal":
    case "cyan":
      return "icon-33";
    case "blue":
    case "purple":
      return "icon-35";
    case "white":
    case "gray":
      return "icon-32";
    default:
      return "icon-31";
  }
}

/** Only a stored legacy pick still draws the old mascot; a missing or junk pick took its style from the color. */
const drawsMascot = (bot: BotAvatarProps["bot"], style: BotAvatarChoice) => bot.mascotStyle === style && !isBotAvatarId(style);

/** The picture BotAvatar shows while nothing fails: the photo, else the stock icon; none for an old mascot. */
export function botFace(bot: BotAvatarProps["bot"]): string | undefined {
  const profile = botAvatarProfile(bot);
  if (profile.avatarCrop !== "mascot" && profile.avatarUrl) return profile.avatarUrl;
  if (drawsMascot(bot, profile.mascotStyle)) return undefined;
  return botAvatarAssetPath(isBotAvatarId(profile.mascotStyle) ? profile.mascotStyle : winkFallback(bot.color));
}

/**
 * The one renderer for a bot's chosen profile image. Malformed persisted
 * values and images that fail to load both fall back to the Wink logo,
 * so an old/corrupt profile can never leave a broken-image icon in the app.
 */
export function BotAvatar({ bot, size = 44, label, orbitRing = false, ...mascotProps }: BotAvatarProps) {
  const profile = isRoomBotPicture(bot.portrait) ? { ...botAvatarProfile(bot), avatarUrl: bot.portrait, avatarCrop: "rounded" as const } : botAvatarProfile(bot);
  const [imageFailed, setImageFailed] = useState(false);
  const [presetFailed, setPresetFailed] = useState(false);
  // the logo itself failed: the next round mounts it afresh, since the same src never loads again
  const logoFailed = useRef(false);
  const [logoMount, setLogoMount] = useState(0);
  const round = useAvatarRound();

  useEffect(() => {
    setImageFailed(false);
    setPresetFailed(false);
    if (logoFailed.current) setLogoMount((mount) => mount + 1);
    logoFailed.current = false;
  }, [profile.avatarUrl, profile.mascotStyle, round]);

  const image = profile.avatarCrop !== "mascot" && Boolean(profile.avatarUrl) && !imageFailed;
  const legacy = !image && !imageFailed && drawsMascot(bot, profile.mascotStyle);
  const fallback = winkFallback(bot.color);
  const icon = isBotAvatarId(profile.mascotStyle) && !presetFailed ? profile.mascotStyle : fallback;
  const { t } = useI18n();
  const alt = label ?? (bot.name ? t("avatar.bot", { name: bot.name }) : t("avatar.unnamed"));
  let face: ReactNode;
  if (legacy) {
    face = (
      <MausAvatar
        {...mascotProps}
        color={bot.color}
        mascotStyle={resolveMascotStyle(profile.mascotStyle, bot.color)}
        size={size}
        label={label ?? bot.name}
      />
    );
  } else if (!image) {
    face = (
      <img
        key={logoMount}
        src={botAvatarAssetPath(icon)}
        alt={alt}
        width={size}
        height={size}
        draggable={false}
        onError={icon === fallback ? () => void (logoFailed.current = true) : () => setPresetFailed(true)}
        className="block shrink-0"
        style={{ width: size, height: size }}
      />
    );
  } else {
    const radius =
      profile.avatarCrop === "circle"
        ? "50%"
        : profile.avatarCrop === "rounded"
          ? "22%"
          : "0";
    face = (
      <img
        src={profile.avatarUrl}
        alt={alt}
        width={size}
        height={size}
        draggable={false}
        onError={() => setImageFailed(true)}
        className="block shrink-0 bg-raised object-cover"
        style={{ width: size, height: size, borderRadius: radius }}
      />
    );
  }

  if (!orbitRing) return face;
  return (
    <OrbitRingFrame
      still={orbitRing === "still"}
      style={workingRingStyle({
        size,
        crop: profile.avatarCrop,
        mascotStyle: legacy ? profile.mascotStyle : icon,
        image,
      })}
    >
      {face}
    </OrbitRingFrame>
  );
}

/** A bot as a room knows it: a teammate's or the host's carries only these, from its owner. */
export type RoomBotLook = { name: string; color?: string | null; mascotStyle?: string | null; portrait?: string };

export function roomBotFace(bot: RoomBotLook) {
  if (isRoomBotPicture(bot.portrait)) return bot.portrait;
  const profile = botAvatarProfile({ ...bot, color: DEFAULT_MAUS_COLOR });
  return botAvatarAssetPath(isBotAvatarId(profile.mascotStyle) ? profile.mascotStyle : winkFallback(bot.color));
}

/** Every room view draws a bot here, so a room bot looks the same in every spot and on every PC. */
export function RoomBotAvatar({ bot, ...props }: Omit<BotAvatarProps, "bot"> & { bot: RoomBotLook | BotAvatarProps["bot"] }) {
  return <BotAvatar {...props} bot={{ ...bot, color: (bot.color || DEFAULT_MAUS_COLOR) as MausColor }} />;
}

/** "first last" → "FL", "first" → "F", email starting with "y" → "Y", unset → "" (InitialsAvatar draws a person icon) */
export function profileInitials(profile?: { name?: string; email?: string }): string {
  const name = profile?.name?.trim();
  if (name) {
    const words = name.split(/\s+/);
    return words
      .slice(0, 2)
      .map((w) => w[0]!.toUpperCase())
      .join("");
  }
  const email = profile?.email?.trim();
  return email ? email[0]!.toUpperCase() : "";
}

export function InitialsAvatar({
  initials,
  imageUrl,
  size = 32,
  pending = false,
  tone = "bg-raised",
}: {
  initials: string;
  imageUrl?: string;
  size?: number;
  pending?: boolean;
  tone?: string;
}) {
  const [imageFailed, setImageFailed] = useState(false);
  const round = useAvatarRound();
  useEffect(() => setImageFailed(false), [imageUrl, round]);
  if (pending) {
    return <div aria-hidden="true" className="shrink-0 animate-pulse rounded-full bg-raised motion-reduce:animate-none" style={{ width: size, height: size }} />;
  }
  if (imageUrl && !imageFailed) {
    return (
      <img
        src={imageUrl}
        alt=""
        width={size}
        height={size}
        draggable={false}
        onError={() => setImageFailed(true)}
        className="block shrink-0 rounded-full bg-raised object-cover"
        style={{ width: size, height: size }}
      />
    );
  }
  return (
    <div
      className={`flex shrink-0 items-center justify-center rounded-full ${tone} text-ink-secondary font-medium`}
      style={{ width: size, height: size, fontSize: size * 0.38 }}
    >
      {initials || <User size={size * 0.6} aria-hidden="true" />}
    </div>
  );
}

/** A person in a member list. The green dot is cut out of the face, so its edge is whatever lies behind the row. */
export function PersonFace({ name, imageUrl, online = false }: { name: string; imageUrl?: string; online?: boolean }) {
  const { t } = useI18n();
  const hint = online ? t("team.online") : undefined;
  return (
    <span role={hint && "img"} aria-label={hint} title={hint} className="member-face relative flex shrink-0 *:pointer-events-none">
      <span className={online ? "flex mask-[radial-gradient(circle_at_21px_21px,transparent_5.5px,#000_6px)]" : "flex"}>
        <InitialsAvatar initials={profileInitials({ name })} imageUrl={imageUrl} size={24} tone="bg-control" />
      </span>
      {online && <span data-online className="absolute -bottom-px -right-px size-2 rounded-full bg-success" />}
    </span>
  );
}
