// Choosing a skin is a visual decision, so the options are shown visually: each
// card carries a working miniature of the app rendered in that skin, not a row
// of paint chips. That works because the skin blocks in styles.css are keyed on
// `[data-skin]` rather than `:root[data-skin]` — any element can open a skin
// context for its own subtree, so the miniature styles itself and can never
// drift from what picking it actually does.
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Check, ChevronDown } from "lucide-react";
import { LIGHT_SKIN_IDS, OFFERED_SKINS, SKINS, SKIN_CHANGE_EVENT, applySkin, readSkin, readTriedSkins, type SkinId } from "@/lib/skins";
import astraDarkTall from "@/assets/astra-dark-tall.webp";
import astraTall from "@/assets/astra-tall.webp";
import { useI18n } from "@/lib/i18n";
import { cn } from "@/lib/cn";
import { reducedMotion } from "@/lib/phone-swipe";
import { revealOnOpen } from "@/lib/reveal-on-open";
import { trackScreen } from "@/lib/usage-stats";
import { startScene, type SceneHost } from "@/scenes/scene-host";
import { sceneOf, type SceneId } from "./ChatScene";
import { PromptBanner } from "./PromptBanner";
import { useSeen } from "./ShowCard";
import { useWaveCovered } from "./use-wave-ready";
import { startTogether } from "./mini-scene-batch";
import { Section } from "./SettingsPrimitives";
import { Fold } from "./Fold";

// New badges and featured placement are independent. A new release must not grow the front rows.
const NEW_SKIN_IDS: readonly SkinId[] = ["sky-palace", "event-horizon", "terminal-gray", "glass-waves", "samurai-ink", "night-rain", "warp", "neon-grid", "lagoon", "lagoon-night", "snow", "snow-night", "precision-dimmed", "bronze"];
const FEATURED_SKIN_IDS: readonly SkinId[] = [
  "glass-waves", "samurai-ink", "warp", "snow-night",
  "precision-arcade", "github-dimmed", "astra-dark", "terminal",
  "astra", "precision-arcade-light", "atelier", "ledger",
];

// They move by the light behind the chat, not by a scene: under Animated as well as in their own section.
const ALSO_ANIMATED_IDS: readonly SkinId[] = ["precision-arcade", "precision-arcade-light"];

const WAVE_STILLS: Partial<Record<SkinId, string>> = { astra: astraTall, "astra-dark": astraDarkTall };
const STILLS = import.meta.glob<string>("../scenes/tiles/*-tall.{jpg,png}", { query: "?no-inline", import: "default", eager: true });

/** An animated theme's own scene, looping while its tile is visible; a still tile under reduced motion. */
function MiniScene({ scene }: { scene: SceneId }) {
  const layer = useRef<HTMLDivElement>(null);
  const covered = useWaveCovered(scene === "astra");
  const [visible, setVisible] = useState(() => typeof IntersectionObserver === "undefined");
  useEffect(() => {
    // Pausing offscreen loops still holds GPU contexts that can evict the first tile when chat starts.
    const thread = layer.current?.parentElement;
    if (!thread || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) => setVisible(entries[entries.length - 1]!.isIntersecting));
    observer.observe(thread);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    const el = layer.current;
    const tile = el?.closest<HTMLElement>("[data-skin]");
    if (covered || !visible || !el || !tile) return;
    let live = true;
    let host: SceneHost | undefined;
    // A phone lays the scene out at its still's size; it covers the thread as the still does (scenes.css). Layout sizes: ancestors may be mid-transform.
    const fit = new ResizeObserver(([entry]) => {
      const box = entry!.borderBoxSize[0]!;
      const style = getComputedStyle(el);
      const scale = parseFloat(style.getPropertyValue("--mini-scale"));
      el.style.setProperty("--mini-cover", String(Math.max(box.inlineSize / (parseFloat(style.width) * scale), box.blockSize / (parseFloat(style.height) * scale))));
    });
    fit.observe(el.parentElement!);
    // A phone's still is the scene's own first canvas, drawn as a canvas in the scene's layer: an image there lands on other subpixels.
    let still: HTMLCanvasElement | undefined;
    const url = window.matchMedia?.("(orientation: portrait)").matches ? (WAVE_STILLS[tile.dataset.skin as SkinId] ?? STILLS[`../scenes/tiles/${tile.dataset.skin}-tall.jpg`] ?? STILLS[`../scenes/tiles/${tile.dataset.skin}-tall.png`]) : undefined;
    if (url) {
      const image = new Image();
      image.src = url;
      image.decode().then(() => {
        if (!live || el.dataset.live !== undefined) return;
        // A scene sizes its canvas by the screen's density, up to the still's own.
        const density = Math.min(1, (parseFloat(getComputedStyle(el).width) * devicePixelRatio) / image.naturalWidth);
        still = document.createElement("canvas");
        still.width = Math.round(image.naturalWidth * density);
        still.height = Math.round(image.naturalHeight * density);
        const paint = still.getContext("2d");
        if (paint) paint.imageSmoothingQuality = "high";
        paint?.drawImage(image, 0, 0, still.width, still.height);
        el.prepend(still);
        el.dataset.still = "";
      }, () => {});
    }
    const stopScene = () => {
      host?.stop();
      host = undefined;
      delete el.dataset.live;
    };
    // Context loss does not bubble. Reveal the existing still instead of a broken canvas.
    el.addEventListener("webglcontextlost", stopScene, true);
    const cancel = reducedMotion() ? () => {} : startTogether({
      scene,
      start(module) {
        if (!live) return;
        try {
          // A loop is the longest runner, so every tile also rests on blur.
          host = startScene(el, { ...module, pauseOnBlur: true }, document.documentElement, tile);
          host.emit({ name: "loop" });
          still?.remove();
          delete el.dataset.still;
          el.dataset.live = "";
        } catch {
          // A scene that cannot start (no canvas) leaves the still tile.
          stopScene();
        }
      },
    });
    return () => {
      live = false;
      cancel();
      fit.disconnect();
      el.removeEventListener("webglcontextlost", stopScene, true);
      stopScene();
      still?.remove();
      delete el.dataset.still;
    };
  }, [scene, visible, covered]);
  return <div ref={layer} data-mini-scene={scene} />;
}

/**
 * The app's own layout at roughly 1/14 scale: rail, sidebar with a selected
 * row, thread, composer. The selected row and the send button are drawn in the
 * accent on purpose — a skin is mostly judged by where its colour lands, and a
 * single dot was too small to judge.
 */
function Miniature({ skin, twin }: { skin: SkinId; twin: boolean }) {
  const scene = sceneOf(skin);
  const tile = useRef<HTMLDivElement>(null);
  const seen = useSeen(tile, !scene && !twin);
  const thread = useRef<HTMLDivElement>(null);
  const lit = useSeen(thread, twin);
  if (!scene && !twin && !seen) return <div ref={tile} aria-hidden className="h-[78px] w-full" />;
  return (
    <div
      data-skin={skin}
      aria-hidden="true"
      className="flex h-[78px] w-full overflow-hidden rounded-lg bg-app ring-1 ring-hairline/60"
    >
      {/* rail */}
      <div className="flex w-[11px] shrink-0 flex-col items-center gap-[3px] bg-panel pt-[5px]">
        <span className="size-[5px] rounded-full bg-accent" />
        <span className="size-[5px] rounded-full bg-ink-secondary/40" />
        <span className="size-[5px] rounded-full bg-ink-secondary/40" />
      </div>
      {/* sidebar — the top row is the selected conversation */}
      <div className="flex w-[30px] shrink-0 flex-col gap-[3px] border-r border-hairline bg-panel p-[4px]">
        <span className="flex h-[9px] w-full items-center gap-[2px] rounded-sm bg-raised px-[2px]">
          <span className="size-[4px] shrink-0 rounded-full bg-accent" />
          <span className="h-[2px] flex-1 rounded-full bg-ink/50" />
        </span>
        <span className="h-[3px] w-[80%] rounded-full bg-ink-secondary/30" />
        <span className="h-[3px] w-[62%] rounded-full bg-ink-secondary/30" />
        <span className="h-[3px] w-[74%] rounded-full bg-ink-secondary/30" />
      </div>
      {/* thread */}
      <div ref={thread} data-mini-thread="" className="relative isolate flex min-w-0 flex-1 flex-col gap-[4px] p-[6px]">
        {scene && <MiniScene scene={scene} />}
        {lit && (
          <div className="absolute inset-0 -z-10">
            <PromptBanner tileSkin={skin} transcriptKey={`tile:${skin}`} cell={14} intro={null} backdrop working />
          </div>
        )}
        <span className="h-[13px] w-[62%] self-end rounded-md bg-bubble-user" />
        <div className="flex w-[88%] flex-col gap-[3px] rounded-md bg-card p-[4px]">
          <span className="h-[2px] w-full rounded-full bg-ink/45" />
          <span className="h-[2px] w-[85%] rounded-full bg-ink/45" />
          <span className="h-[2px] w-[60%] rounded-full bg-ink-secondary/40" />
        </div>
        <div className="mt-auto flex items-center gap-[4px]">
          <span className="h-[11px] flex-1 rounded-full bg-inset ring-1 ring-hairline" />
          {/* filled accent with its own ink — Foundry's inversion reads right
              here: bright brass carrying a dark mark, where the others carry
              a light one */}
          <span className="flex size-[11px] items-center justify-center rounded-full bg-accent">
            <span
              className="h-[1.5px] w-[5px] rounded-full"
              style={{ background: "var(--color-accent-ink)" }}
            />
          </span>
        </div>
      </div>
    </div>
  );
}

// The fold mounts its content through the close, when the selected theme changes groups.
function MoreThemes({ children }: { children: () => ReactNode }) {
  return children();
}

/** `reveal`: scroll to the first of these tiles, once per request. */
export function SkinPicker({ reveal }: { reveal?: readonly SkinId[] | null }) {
  const { t } = useI18n();
  const grid = useRef<HTMLDivElement>(null);
  // The document is the source of truth, not storage: main.tsx has already
  // stamped it, and reading it back keeps the checkmark honest even if the
  // skin was set some other way.
  // SAFETY: main.tsx writes this attribute from applySkin() before the first
  // paint, and readSkin() covers the case where it is absent or unreadable.
  const [active, setActive] = useState<SkinId>(
    () => (document.documentElement.dataset.skin as SkinId) || readSkin(),
  );
  // A theme picked from the open fold stays put until the fold closes, so keyboard focus is not lost.
  const [openSkin, setOpenSkin] = useState<SkinId | null>(null);
  const expanded = openSkin !== null;
  const opening = useRef<"manual" | "reveal" | null>(null);
  const moreId = useId();
  const more = useRef<HTMLDivElement>(null);
  const [tried, setTried] = useState(readTriedSkins);

  // The theme-cycle hotkey calls applySkin() directly, outside this
  // component's own onClick - without this, the checkmark would go stale.
  useEffect(() => {
    const onChange = () => {
      setActive((document.documentElement.dataset.skin as SkinId) || readSkin());
      setTried(readTriedSkins());
    };
    window.addEventListener(SKIN_CHANGE_EVENT, onChange);
    return () => window.removeEventListener(SKIN_CHANGE_EVENT, onChange);
  }, []);

  const featured = FEATURED_SKIN_IDS.map((id) => SKINS.find((skin) => skin.id === id)!);
  // Keep the selected theme in the last slot of its own row. Freeze the order while More is open.
  const pinned = openSkin ?? active;
  if (!FEATURED_SKIN_IDS.includes(pinned)) {
    const current = OFFERED_SKINS.find((skin) => skin.id === pinned);
    if (current) {
      const group = (skin: (typeof SKINS)[number]) => skin.animated ? "animated" : LIGHT_SKIN_IDS.has(skin.id) ? "light" : "dark";
      const slot = featured.findLastIndex((skin) => group(skin) === group(current));
      if (slot >= 0) featured[slot] = current;
    }
  }
  const extra = OFFERED_SKINS.filter((skin) => !featured.includes(skin));

  const scrollToRequest = () => {
    if (!reveal?.length) return;
    const tile = grid.current?.querySelector(reveal.map((id) => `[data-skin-tile="${id}"]`).join(", "));
    tile?.scrollIntoView({ block: "start", behavior: reducedMotion() ? "instant" : "smooth" });
  };
  useEffect(() => {
    if (opening.current === "reveal") return;
    const target = reveal?.length === 1 ? reveal[0] : null;
    if (target === "event-horizon" && (!expanded || opening.current === "manual") && extra.some((skin) => skin.id === target)) {
      opening.current = "reveal";
      setOpenSkin(pinned);
    } else {
      scrollToRequest();
    }
  }, [reveal]);

  const onOpened = () => {
    if (opening.current === "reveal") scrollToRequest();
    else revealOnOpen(more.current?.querySelector<HTMLElement>("[data-skin-tile]") ?? null);
    opening.current = null;
  };

  const groups = (skins: typeof SKINS) => [
    { key: "settings.skin.animated", skins: [...skins.filter((skin) => skin.animated), ...skins.filter((skin) => ALSO_ANIMATED_IDS.includes(skin.id))] },
    { key: "settings.skin.dark", skins: skins.filter((skin) => !skin.animated && !LIGHT_SKIN_IDS.has(skin.id)) },
    { key: "settings.skin.light", skins: skins.filter((skin) => !skin.animated && LIGHT_SKIN_IDS.has(skin.id)) },
  ] as const;

  const renderGroups = (items: typeof SKINS) => groups(items).filter(({ skins }) => skins.length > 0).map(({ key, skins }) => (
    <Section key={key} title={t(key)}>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {skins.map((skin) => {
          const selected = skin.id === active;
          const twin = key === "settings.skin.animated" && !skin.animated;
          const isNew = !selected && NEW_SKIN_IDS.includes(skin.id) && !tried.includes(skin.id);
          return (
            <button
              key={skin.id}
              type="button"
              data-skin-tile={skin.id}
              data-list-press={skin.id}
              // The keyboard meets each theme once, in its own section.
              tabIndex={twin ? -1 : undefined}
              onClick={() => {
                applySkin(skin.id);
                setActive(skin.id);
              }}
              aria-pressed={selected}
              className={cn(
                "flex flex-col gap-2 rounded-xl border p-2 text-left transition-colors",
                selected
                  ? "border-accent-border bg-control"
                  : "border-hairline/60 hover:border-hairline hover:bg-control/50",
              )}
            >
              <Miniature skin={skin.id} twin={twin} />
              <div className="flex items-start gap-1.5 px-0.5 pb-0.5">
                {/* A long name wraps inside its own box, so the New tag never drops under it or covers it. */}
                <div className="min-w-0 flex-1 break-words">
                  <div className="text-[13px] font-medium text-ink">{skin.nameKey ? t(skin.nameKey) : skin.name}</div>
                </div>
                {selected && <Check size={13} className="mt-0.5 shrink-0 text-accent-text" />}
                {isNew && (
                  <span data-skin-new className="shrink-0 rounded-full border border-accent/40 bg-accent/15 px-1.5 text-[10.5px] leading-[17px] font-semibold text-accent-text">
                    {t("settings.skin.new")}
                  </span>
                )}
              </div>
            </button>
          );
        })}
      </div>
    </Section>
  ));

  return (
    <div ref={grid} className="flex flex-col gap-4">
      {renderGroups(featured)}
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={moreId}
        onClick={() => {
          if (!expanded) trackScreen("settings-more-themes");
          opening.current = expanded ? null : "manual";
          setOpenSkin(expanded ? null : active);
        }}
        className="flex min-h-11 items-center justify-between gap-2 rounded-lg border border-hairline/60 px-3 py-2 text-left text-[13px] font-medium text-ink hover:bg-control/50"
      >
        {t("settings.skin.more", { count: extra.length })}
        <ChevronDown size={16} className={cn("shrink-0 transition-transform", expanded && "rotate-180")} />
      </button>
      <Fold open={expanded} id={moreId} className="-mt-4" onOpened={onOpened}>
        <div ref={more} className="flex flex-col gap-4 pt-4"><MoreThemes>{() => renderGroups(extra)}</MoreThemes></div>
      </Fold>
    </div>
  );
}
