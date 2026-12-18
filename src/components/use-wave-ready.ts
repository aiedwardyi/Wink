import { useEffect, useState, useSyncExternalStore } from "react";

// Leave the still in place for the opening paint, even when the shader chunk is cached.
export function useWaveReady(active: boolean) {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    if (!active) return;
    const motion = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    if (!motion) return;
    let frame = 0;
    const change = () => {
      cancelAnimationFrame(frame);
      if (motion.matches) setReady(false);
      else frame = requestAnimationFrame(() => { frame = requestAnimationFrame(() => setReady(true)); });
    };
    change();
    motion.addEventListener?.("change", change);
    return () => {
      motion.removeEventListener?.("change", change);
      cancelAnimationFrame(frame);
      setReady(false);
    };
  }, [active]);
  return ready;
}

function watchPicker(sync: () => void) {
  window.addEventListener("orbit:model-picker", sync);
  return () => window.removeEventListener("orbit:model-picker", sync);
}

const ignore = () => () => {};
const pickerOpen = () => !!document.querySelector("[data-model-picker-content]");
const closed = () => false;

export function useWaveCovered(active: boolean) {
  return useSyncExternalStore(active ? watchPicker : ignore, active ? pickerOpen : closed, closed);
}
