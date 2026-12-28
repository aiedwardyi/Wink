import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useWaveReady } from "@/components/use-wave-ready";
import type { SceneHost } from "@/scenes/scene-host";
import { onTheme, readTheme } from "./seat";
import "./wave.css";

let host: SceneHost | undefined;
/** On a door page the wave rolls on; in the chat it moves as it does for members. */
let mood: "loop" | "busy" | "reply" = "loop";

function turn(to: typeof mood): void {
  mood = to;
  host?.emit({ name: to });
}

/** The app's wave behind every page. The still picture in guest.css is the first paint, and it stays wherever the wave cannot or should not run. */
export function Wave() {
  const layer = useRef<HTMLDivElement>(null);
  const theme = useSyncExternalStore(onTheme, readTheme);
  const [stands, setStands] = useState(false);
  const ready = useWaveReady(stands);

  // The page is on the screen with its still picture first: making the wave's canvas can hold a PC for half a second.
  useEffect(() => {
    const painted = new PerformanceObserver(() => {
      painted.disconnect();
      setStands(true);
    });
    const still = new Image();
    // Safari does not tell a page in another site's frame when it was painted.
    still.onload = () => PerformanceObserver.supportedEntryTypes.includes("paint") ? painted.observe({ type: "paint", buffered: true }) : setStands(true);
    still.src = getComputedStyle(document.body, "::before").backgroundImage.slice(5, -2);
    return () => painted.disconnect();
  }, []);
  useEffect(() => {
    if (!ready) return;
    let gone = false;
    import("./wave-motion").then(({ startWave }) => {
      if (gone) return;
      host = startWave(layer.current!);
      if (mood !== "reply") turn(mood);
    }).catch(() => undefined);
    return () => {
      gone = true;
      host?.stop();
      host = undefined;
    };
  }, [ready]);
  useEffect(() => host?.emit({ name: "skin" }), [theme]);

  return <div ref={layer} className="wave" data-chat-scene="" data-skin={theme === "dark" ? "astra-dark" : "astra"} aria-hidden="true" />;
}

/** While an AI works, and for a moment when the guest writes. */
export function useChatWave(working: boolean, wrote: string | undefined): void {
  useEffect(() => turn(working ? "busy" : "reply"), [working]);
  useEffect(() => {
    if (wrote) host?.emit({ name: "send", at: document.body });
  }, [wrote]);
  useEffect(() => () => turn("loop"), []);
}
