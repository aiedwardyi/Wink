import { useEffect, useRef, useState } from "react";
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
import lineClip from "@/assets/install-tiles/line.mp4";
import { useI18n, type LocaleId, type MessageKey } from "@/lib/i18n";
import { shortcutKeys } from "@/lib/shortcuts";
import { LIGHT_SKIN_IDS, useSkin } from "@/lib/skins";
import { trackButton, trackFeature } from "@/lib/usage-stats";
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
  { title: "engineConnect.tileLine", clip: { en: lineClip, ko: lineClip }, lightClip: { en: lineClip, ko: lineClip } },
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
  const frame = useRef<HTMLDivElement>(null);
  const seen = useSeen(frame);
  const still = useClipMotion() !== "play";
  const [shown, setShown] = useState(0);
  const next = (shown + 1) % tiles.length;
  const { title, clip } = tiles[shown];
  const videos = useRef<(HTMLVideoElement | null)[]>([]);
  useEffect(() => {
    const video = videos.current[shown];
    if (video) video.currentTime = 0;
  }, [shown, clip, still]);
  useEffect(() => {
    const video = videos.current[shown];
    if (!video || still || !seen) return;
    if (video.ended) setShown(next);
    else void video.play().catch(() => {});
    return () => video.pause();
  }, [shown, clip, still, seen]);
  return (
    <section data-install-tiles="" className="whats-new install-tiles">
      <div className="whats-new-head">
        <h2>{t("engineConnect.tilesLabel")}</h2>
      </div>
      <div ref={frame} className="whats-new-frame install-tiles-frame" inert>
        {seen && tiles.map((tile, index) => (
          <div key={index} className="install-tiles-layer" data-shown={index === shown || undefined}>
            {still ? <Still src={tile.clip} className="install-tiles-film" /> : (
              <video className="install-tiles-film" ref={(node) => { videos.current[index] = node; }} src={tile.clip} muted playsInline preload="auto" disablePictureInPicture
                onEnded={() => { if (index === shown) setShown(next); }} />
            )}
          </div>
        ))}
      </div>
      <div className="install-tiles-foot">
        <div className="install-tiles-text">
          <p key={`title-${shown}`} className="whats-new-tile-title animate-fade-in">{title}</p>
          {tiles.map((tile, index) => tile.sub && <p key={index} className="whats-new-line install-tiles-sub" data-current={index === shown || undefined} aria-hidden={index !== shown}>{tile.sub}</p>)}
        </div>
        <div className="install-tiles-dots">
          {tiles.map((tile, index) => (
            <button key={index} type="button" aria-label={tile.title} aria-current={index === shown} onClick={() => {
              trackButton("install-tile", String(index), "ok");
              setShown(index);
            }} />
          ))}
        </div>
      </div>
    </section>
  );
}
