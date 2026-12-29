import { Fragment, useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { X } from "lucide-react";
import phoneClip from "@/assets/install-tiles/phone.mp4";
import phoneLightClip from "@/assets/install-tiles/phone-light.mp4";
import phoneKoClip from "@/assets/install-tiles/phone-ko.mp4";
import phoneKoLightClip from "@/assets/install-tiles/phone-ko-light.mp4";
import pickerClip from "@/assets/install-tiles/picker.mp4";
import pickerLightClip from "@/assets/install-tiles/picker-light.mp4";
import pickerKoClip from "@/assets/install-tiles/picker-ko.mp4";
import pickerKoLightClip from "@/assets/install-tiles/picker-ko-light.mp4";
import hotkeysClip from "@/assets/install-tiles/hotkeys.mp4";
import hotkeysLightClip from "@/assets/install-tiles/hotkeys-light.mp4";
import hotkeysKoClip from "@/assets/install-tiles/hotkeys-ko.mp4";
import hotkeysKoLightClip from "@/assets/install-tiles/hotkeys-ko-light.mp4";
import hotkeysMacClip from "@/assets/install-tiles/hotkeys-mac.mp4";
import hotkeysMacLightClip from "@/assets/install-tiles/hotkeys-mac-light.mp4";
import hotkeysMacKoClip from "@/assets/install-tiles/hotkeys-mac-ko.mp4";
import hotkeysMacKoLightClip from "@/assets/install-tiles/hotkeys-mac-ko-light.mp4";
import codeClip from "@/assets/install-tiles/code.mp4";
import codeLightClip from "@/assets/install-tiles/code-light.mp4";
import codeKoClip from "@/assets/install-tiles/code-ko.mp4";
import codeKoLightClip from "@/assets/install-tiles/code-ko-light.mp4";
import { useI18n, type LocaleId, type MessageKey } from "@/lib/i18n";
import { shortcutKeys } from "@/lib/shortcuts";
import { LIGHT_SKIN_IDS, useSkin } from "@/lib/skins";
import { trackButton, trackFeature } from "@/lib/usage-stats";
import { LATE_CLICK_MS } from "@/lib/use-hold-menu";
import { Still, useClipMotion, useSeen } from "./ClipPreview";
import "./WhatsNewCard.css";

type Clip = Record<LocaleId, string>;

export const INSTALL_TILES: { title: MessageKey; sub?: MessageKey; clip: Clip; lightClip: Clip; option?: { clip: Clip; lightClip: Clip } }[] = [
  { title: "engineConnect.tilePicker", sub: "engineConnect.tilePickerSub", clip: { en: pickerClip, ko: pickerKoClip }, lightClip: { en: pickerLightClip, ko: pickerKoLightClip } },
  { title: "engineConnect.tilePhone", clip: { en: phoneClip, ko: phoneKoClip }, lightClip: { en: phoneLightClip, ko: phoneKoLightClip } },
  {
    title: "engineConnect.tileHotkeys",
    clip: { en: hotkeysClip, ko: hotkeysKoClip },
    lightClip: { en: hotkeysLightClip, ko: hotkeysKoLightClip },
    option: { clip: { en: hotkeysMacClip, ko: hotkeysMacKoClip }, lightClip: { en: hotkeysMacLightClip, ko: hotkeysMacKoLightClip } },
  },
  { title: "engineConnect.tileCode", clip: { en: codeClip, ko: codeKoClip }, lightClip: { en: codeLightClip, ko: codeKoLightClip } },
];

export default function InstallTiles() {
  const { t, locale } = useI18n();
  const light = LIGHT_SKIN_IDS.has(useSkin());
  // The hotkeys keycaps read the app's own name for Alt, so a Mac plays the take that says Option.
  const option = shortcutKeys("usage")[0] === "Option";
  useEffect(() => { trackFeature("installtile.open"); }, []);
  const tiles = INSTALL_TILES.map((tile) => {
    const clips = (option && tile.option) || tile;
    return { title: t(tile.title), sub: tile.sub && t(tile.sub), clip: (light ? clips.lightClip : clips.clip)[locale] };
  });
  return <FeatureTiles tiles={tiles} />;
}

export type FeatureTile = {
  title: string;
  sub?: string;
  clip?: string;
  poster?: string;
  seconds?: number;
  name?: string;
  action?: string;
};

type Start = {
  onClose: () => void;
  onSelect: (index: number) => void;
  onStart: (index: number, frame: HTMLElement) => void;
  busy: boolean;
  footer?: ReactNode;
  importing?: boolean;
  memory?: ReactNode;
};

export function FeatureTiles({ tiles, start }: { tiles: FeatureTile[]; start?: Start }) {
  const { t } = useI18n();
  const frame = useRef<HTMLDivElement>(null);
  const inside = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const grid = inside.current;
    if (!grid) return;
    const observer = new ResizeObserver(([entry]) => {
      grid.parentElement?.style.setProperty("--inside", entry.contentRect.height + "px");
    });
    observer.observe(grid);
    return () => observer.disconnect();
  }, []);
  const seen = useSeen(frame);
  const motion = useClipMotion();
  const still = motion === "still" || !start && motion === "paused";
  const [warm, setWarm] = useState(false);
  useEffect(() => {
    if (seen && motion === "play" && start) setWarm(true);
  }, [seen, motion, !!start]);
  const [focus, setFocus] = useState(false);
  // A press holds its card until no click of it can come any more: a slow one or a double click starts what it began on.
  const [held, setHeld] = useState(false);
  useEffect(() => {
    if (!held) return;
    let over: ReturnType<typeof setTimeout> | undefined;
    const down = () => clearTimeout(over);
    const up = () => {
      clearTimeout(over);
      over = setTimeout(() => setHeld(false), LATE_CLICK_MS);
    };
    window.addEventListener("pointerdown", down, true);
    for (const name of ["pointerup", "pointercancel", "blur"]) window.addEventListener(name, up);
    return () => {
      clearTimeout(over);
      window.removeEventListener("pointerdown", down, true);
      for (const name of ["pointerup", "pointercancel", "blur"]) window.removeEventListener(name, up);
    };
  }, [held]);
  const [turn, setTurn] = useState({ shown: 0, from: -1, dir: 1 });
  const { shown, from, dir } = turn;
  const next = (shown + 1) % tiles.length;
  const current = tiles[shown];
  const [failed, setFailed] = useState<Set<string>>(() => new Set());
  const fail = (src: string) => setFailed((old) => new Set(old).add(src));
  const [playing, setPlaying] = useState<{ src: string; seconds: number; waiting?: boolean }>();
  const clip = current.clip && !failed.has(current.clip) ? current.clip : undefined;
  const paused = motion !== "play" || !seen || !!start && (held || focus || start.busy || !!start.importing);
  const videos = useRef<(HTMLVideoElement | null)[]>([]);
  const select = (index: number) => {
    setHeld(false);
    if (index === shown) return;
    const forward = index === next || index > shown && !(shown === 0 && index === tiles.length - 1);
    setPlaying(undefined);
    setTurn({ shown: index, from: still ? -1 : shown, dir: forward ? 1 : -1 });
  };
  useEffect(() => {
    const video = videos.current[shown];
    if (video) video.currentTime = 0;
  }, [shown, clip, still]);
  useEffect(() => {
    const video = videos.current[shown];
    if (!video || paused) return;
    if (video.ended) select(next);
    else void video.play().catch((error) => {
      if (start && clip && error.name !== "AbortError") fail(clip);
    });
    return () => video.pause();
  }, [shown, clip, paused, warm]);
  const label = t("engineConnect.tilesLabel");
  const running = clip && playing?.src === clip;
  const style: CSSProperties & { "--dir": number; "--clip": string } = {
    "--dir": dir, "--clip": (running ? playing.seconds : current.seconds) + "s",
  };
  const nav = (
    <div className={start ? "start-names" : "install-tiles-dots"} role={start ? "navigation" : undefined} aria-label={start && label}>
      {tiles.map((tile, index) => (
        <button key={index} type="button" aria-label={tile.name ?? tile.title} title={start && tile.title} aria-current={index === shown}
          data-done={index === from || undefined}
          onClick={() => {
            if (start) start.onSelect(index);
            else trackButton("install-tile", String(index), "ok");
            select(index);
          }}>
          {start && <><span key={tile.clip} className="start-progress" onAnimationEnd={(event) => {
            if (event.animationName === "clip-fills" && index === shown && !clip && !paused) select(next);
          }} />{tile.name}</>}
        </button>
      ))}
    </div>
  );
  const content = (
    <>
      <div className="whats-new-head">
        <h2>{label}</h2>
        {start && <button type="button" className="whats-new-x" aria-label={t("whatsNew.close")} onClick={start.onClose}><X size={14} /></button>}
      </div>
      <div ref={frame} className="whats-new-frame install-tiles-frame" inert>
        {tiles.map((tile, index) => {
          const active = index === shown;
          const outgoing = index === from;
          if (start ? !active && !outgoing && !(warm && index === next) : !seen) return null;
          const movie = start && (!warm || still || tile.clip && failed.has(tile.clip)) ? undefined : tile.clip;
          return (
            <div key={index} className="install-tiles-layer" data-shown={active || undefined} data-gone={outgoing || undefined}
              onAnimationEnd={start && ((event) => {
                if (event.animationName === "start-out") setTurn((turn) => turn.from === index ? { ...turn, from: -1 } : turn);
              })}>
              {tile.poster && <img src={tile.poster} alt="" draggable={false} />}
              {movie && (still ? <Still src={movie} /> : (
                <video ref={(node) => { videos.current[index] = node; }} src={movie} poster={tile.poster} muted playsInline preload="auto" disablePictureInPicture
                  onPlaying={start && ((event) => {
                    if (active) setPlaying({ src: movie, seconds: event.currentTarget.duration });
                  })}
                  onWaiting={start && (() => { if (active && running) setPlaying({ ...playing, waiting: true }); })}
                  onError={start && (() => fail(movie))}
                  onEnded={() => { if (active && !paused) select(next); }} />
              ))}
            </div>
          );
        })}
      </div>
      <div className="install-tiles-foot">
        <div className="install-tiles-text">
          <p key={`title-${shown}`} className={start ? "whats-new-tile-title" : "whats-new-tile-title animate-fade-in"}>{current.title}</p>
          {tiles.map((tile, index) => <Fragment key={index}>
            {start && <span className="start-fit" aria-hidden>{tile.title}</span>}
            {tile.sub && <p className="whats-new-line install-tiles-sub" data-current={index === shown || undefined} aria-hidden={index !== shown}>{tile.sub}</p>}
          </Fragment>)}
        </div>
        {start ? (
          <button type="button" className="whats-new-done" aria-busy={start.busy} disabled={start.busy}
            onPointerDown={() => setHeld(true)}
            onClick={() => { if (frame.current) start.onStart(shown, frame.current); }}>
            <span key={shown}>{current.action}</span>
          </button>
        ) : nav}
      </div>
      {start && nav}
    </>
  );
  if (!start) return <section data-install-tiles="" className="whats-new install-tiles">{content}</section>;
  return (
    <div className="start-card" data-start-card="" data-importing={start.importing || undefined}
      onFocus={(event) => setFocus(event.target.matches(":focus-visible"))} onKeyDown={() => setFocus(true)}
      onBlur={() => setFocus(false)}>
      <section className="whats-new install-tiles" style={style} data-turning={from >= 0 || undefined} data-paused={paused || !!clip && (!running || playing.waiting) || undefined}>
        <div ref={inside} className="start-inside">
          <div className="start-show" inert={start.importing}>{content}</div>
          {start.memory && <div className="start-fold" inert={!start.importing}>{start.memory}</div>}
        </div>
      </section>
      {start.footer}
    </div>
  );
}
