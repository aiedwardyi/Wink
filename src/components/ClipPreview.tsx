import { useEffect, useRef, useState, type RefObject } from "react";

/** Animated images keep decoding while mounted, so a preview only mounts while it can be seen. */
export function useSeen(ref: RefObject<HTMLElement | null>): boolean {
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    const node = ref.current;
    if (!node || typeof IntersectionObserver === "undefined") return;
    let inView = false;
    const update = () => setSeen(inView && document.visibilityState === "visible");
    const observer = new IntersectionObserver(([entry]) => {
      inView = entry.isIntersecting;
      update();
    });
    observer.observe(node);
    document.addEventListener("visibilitychange", update);
    return () => {
      observer.disconnect();
      document.removeEventListener("visibilitychange", update);
    };
  }, [ref]);
  return seen;
}

function clipMotion() {
  if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return "still";
  return document.documentElement.hasAttribute("data-orbit-idle") ? "paused" : "play";
}

export function useClipMotion() {
  const [motion, setMotion] = useState(clipMotion);
  useEffect(() => {
    const update = () => setMotion(clipMotion());
    const observer = new MutationObserver(update);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-orbit-idle"] });
    const media = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    media?.addEventListener?.("change", update);
    update();
    return () => {
      observer.disconnect();
      media?.removeEventListener?.("change", update);
    };
  }, []);
  return motion;
}

export const isVideo = (src: string) => src.endsWith(".mp4");

export function Still({ src, className }: { src: string; className?: string }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const draw = (source: CanvasImageSource, width: number, height: number) => {
      const node = canvas.current;
      if (!node) return;
      node.width = width;
      node.height = height;
      node.getContext("2d")?.drawImage(source, 0, 0);
    };
    if (isVideo(src)) {
      const video = document.createElement("video");
      video.muted = true;
      video.playsInline = true;
      video.preload = "auto";
      video.onloadeddata = () => draw(video, video.videoWidth, video.videoHeight);
      video.src = src;
      return () => {
        video.onloadeddata = null;
        video.removeAttribute("src");
        video.load();
      };
    }
    const image = new Image();
    image.onload = () => draw(image, image.naturalWidth, image.naturalHeight);
    image.src = src;
    return () => {
      image.onload = null;
    };
  }, [src]);
  return <canvas ref={canvas} className={className} />;
}
