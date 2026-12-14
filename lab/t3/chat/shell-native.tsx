import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { readGeometry } from "@/lib/geometry";
import { systemSkin } from "@/lib/skins";
import type { Bot, ModelSelection } from "@/state/store";
import styles from "@/styles.css?inline";
import { checkLabMode } from "./shell-mode";
import { WinkShell } from "./shell";
import { NativeSidebarState } from "./shell-state";

type NativeDisplay = {
  labMode: "native";
  url: string;
  threadId: string;
  name: string;
  selection: ModelSelection;
};

export function mountNativeShell({ labMode, url, threadId, name, selection }: NativeDisplay) {
  checkLabMode(labMode);
  const root = document.querySelector<HTMLElement>("body > #root[data-wink-inner]");
  if (labMode !== "native" || location.href !== url || location.search || location.hash ||
      !/^[\w:-]+$/.test(threadId) || !/^\/(?:[\w-]|%3A)+\/[^/]+$/.test(location.pathname) ||
      location.pathname.split("/")[2] !== encodeURIComponent(threadId) ||
      !root?.querySelector("[data-chat-column]") || !name?.trim() || !selection?.instanceId || !selection.model) {
    throw new Error("Expected the mounted native thread");
  }
  const bot: Bot = {
    id: threadId, threadId, name, title: "", description: "", notifications: false,
    color: "blue", unread: false, messages: [], modelSelection: selection,
  };
  // Slotted content stays in the top-level document under T3's own React root.
  const host = document.createElement("div");
  host.dataset.winkDisplay = "";
  host.style.cssText = "height:100dvh;overflow:clip";
  const shadow = host.attachShadow({ mode: "open" });
  const shell = createRoot(shadow);
  const fit = document.createElement("style");
  fit.textContent = '[data-wink-display] > #root[data-wink-inner] :is([data-slot="sidebar-wrapper"], [data-slot="sidebar-inset"]) { max-height: 100%; }';
  document.head.append(fit);
  root.before(host);
  host.append(root);
  const unmount = () => {
    shell.unmount();
    fit.remove();
    host.replaceWith(root);
  };
  try {
    flushSync(() => shell.render(
      <NativeSidebarState bot={bot}>
        <style>{styles}</style>
        <div className="h-full bg-app font-sans text-ink" data-skin={systemSkin()}
          ref={node => node?.setAttribute("data-shape", readGeometry())}>
          <WinkShell labMode={labMode}><slot /></WinkShell>
        </div>
      </NativeSidebarState>,
    ));
    if (!shadow.querySelector("[data-wink-inner-slot] slot")) throw new Error("Missing native slot");
    return unmount;
  } catch (error) {
    unmount();
    throw error;
  }
}
