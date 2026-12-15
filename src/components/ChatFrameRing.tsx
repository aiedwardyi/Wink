import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useRainbowBox } from "@/lib/rainbow-box";

import { RainbowRing } from "./RainbowRing";

type Props = {
  doc: Document;
  shown: boolean;
  sent?: string;
  sendRef: RefObject<((at?: Element) => void) | null>;
};

export function ChatFrameRing({ doc, shown, sent, sendRef }: Props) {
  const [box, setBox] = useState<HTMLElement>();
  const last = useRef(sent);

  useLayoutEffect(() => {
    const root = document.documentElement;
    const target = doc.documentElement;
    function sync() {
      const idle = shown ? root.dataset.orbitIdle : "hidden";
      if (idle) target.dataset.orbitIdle = idle;
      else delete target.dataset.orbitIdle;
      if (root.dataset.shape) target.dataset.shape = root.dataset.shape;
      else delete target.dataset.shape;
    }
    sync();
    const appearance = new MutationObserver(sync);
    appearance.observe(root, { attributes: true, attributeFilter: ["data-orbit-idle", "data-shape"] });
    return () => appearance.disconnect();
  }, [doc, shown]);

  useLayoutEffect(() => {
    if (!shown) return;
    // The page replaces the surface when it changes composer modes.
    let surface: HTMLElement | null = null;
    function find() {
      if (surface?.isConnected) return;
      surface = doc.querySelector("[data-chat-composer-main-surface]");
      setBox(surface ?? undefined);
    }
    find();
    const observer = new MutationObserver(find);
    observer.observe(doc.body, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [doc, shown]);

  useEffect(() => {
    if (shown && sent && sent !== last.current && box) sendRef.current?.(box);
    last.current = sent;
  }, [sent, shown, sendRef, box]);

  return shown && box?.ownerDocument === doc && <Outline box={box} />;
}

function Outline({ box }: { box: HTMLElement }) {
  const mode = useRainbowBox();
  useLayoutEffect(() => {
    box.dataset.orbitComposerFrame = "";
    box.toggleAttribute("data-rainbow", mode !== "off");
    return () => {
      delete box.dataset.orbitComposerFrame;
      delete box.dataset.rainbow;
    };
  }, [box, mode]);
  return mode === "off" ? null : createPortal(<RainbowRing theme={mode === "theme"} />, box);
}
