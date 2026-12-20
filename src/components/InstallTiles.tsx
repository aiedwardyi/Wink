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
import { useI18n, type LocaleId, type MessageKey } from "@/lib/i18n";
import { reducedMotion } from "@/lib/phone-swipe";
import { shortcutKeys } from "@/lib/shortcuts";
import { LIGHT_SKIN_IDS, useSkin } from "@/lib/skins";
import { trackButton, trackFeature } from "@/lib/usage-stats";
import { Still, useSeen } from "./WhatsNewCard";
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
  const frame = useRef<HTMLDivElement>(null);
  const seen = useSeen(frame);
  const still = reducedMotion();
  const [shown, setShown] = useState(0);
  const videos = useRef<(HTMLVideoElement | null)[]>([]);
  useEffect(() => { trackFeature("installtile.open"); }, []);
  useEffect(() => {
    videos.current.forEach((video, index) => {
      if (!video) return;
      if (index !== shown) {
        video.pause();
        return;
      }
      video.currentTime = 0;
      void video.play().catch(() => {});
    });
  }, [shown, seen, light, locale]);
  return (
    <section data-install-tiles className="whats-new install-tiles">
      <div className="whats-new-head">
        <h2>{t("engineConnect.tilesLabel")}</h2>
      </div>
      <div ref={frame} className="whats-new-frame install-tiles-frame">
        {seen && INSTALL_TILES.map((tile, index) => {
          const clips = (option && tile.option) || tile;
          const clip = (light ? clips.lightClip : clips.clip)[locale];
          return (
            <div key={index} className="install-tiles-layer" data-shown={index === shown || undefined}>
              {still ? <Still src={clip} /> : (
                <video ref={(node) => { videos.current[index] = node; }} src={clip} muted playsInline preload="auto" disablePictureInPicture
                  onEnded={() => setShown((index + 1) % INSTALL_TILES.length)} />
              )}
            </div>
          );
        })}
      </div>
      <div className="install-tiles-foot">
        <div className="install-tiles-text">
          <p key={shown} className="whats-new-tile-title animate-fade-in">{t(INSTALL_TILES[shown].title)}</p>
          {INSTALL_TILES.map((tile, index) => tile.sub && (
            <p key={index} className="whats-new-line install-tiles-sub" data-current={index === shown || undefined} aria-hidden={index !== shown}>{t(tile.sub)}</p>
          ))}
        </div>
        <div className="install-tiles-dots">
          {INSTALL_TILES.map((tile, index) => (
            <button key={index} type="button" aria-label={t(tile.title)} aria-current={index === shown} onClick={() => { trackButton("install-tile", String(index), "ok"); setShown(index); }} />
          ))}
        </div>
      </div>
    </section>
  );
}
