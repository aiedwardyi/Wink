import { createPortal, flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { ModelPicker } from "@/components/ModelPicker";
import { readGeometry } from "@/lib/geometry";
import { systemSkin } from "@/lib/skins";
import type { Bot, ModelSelection } from "@/state/store";
import styles from "@/styles.css?inline";
import { checkLabMode } from "./shell-mode";
import { WinkShell } from "./shell";
import { NativeSidebarState } from "./shell-state";
import { watchThread, type ThreadPicker } from "./shell-thread";
import pickerStyles from "./shell-picker.css?inline";

type NativeDisplay = {
  labMode: "native";
  url: string;
  environmentId: string;
  threadId: string;
  name: string;
  selection: ModelSelection;
};

export function mountNativeShell({ labMode, url, environmentId, threadId, name, selection }: NativeDisplay) {
  checkLabMode(labMode);
  const root = document.querySelector<HTMLElement>("body > #root[data-wink-inner]");
  if (labMode !== "native" || location.href !== url || location.search || location.hash ||
      ![environmentId, threadId].every(part => typeof part === "string" && /^[\w:-]+$/.test(part)) ||
      location.pathname !== "/" + encodeURIComponent(environmentId) + "/" + encodeURIComponent(threadId) ||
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
  const slot = document.createElement("div");
  slot.dataset.winkPicker = "";
  slot.style.minWidth = "0";
  const sheet = document.createElement("style");
  // ModelPicker portals to body. Keep Wink's reset and utilities off the native document.
  sheet.textContent = "@scope ([data-wink-picker], [data-wink-picker-layer]) {" +
    styles.replaceAll(":root", ":scope") + pickerStyles + "}";
  function render(picker?: ThreadPicker) {
    const current = picker ? { ...bot, modelSelection: picker.selection } : bot;
    const active = picker && {
      ...picker,
      choose(next: ModelSelection) {
        if (slot.isConnected && !slot.inert) picker.choose(next);
      },
    };
    shell.render(
      <NativeSidebarState bot={current} picker={active}>
        <style>{styles}</style>
        <div className="h-full bg-app font-sans text-ink" data-skin={systemSkin()}
          ref={node => node?.setAttribute("data-shape", readGeometry())}>
          <WinkShell labMode={labMode}><slot /></WinkShell>
        </div>
        {picker && createPortal(
          <div className="font-sans text-ink" data-skin={systemSkin()}><ModelPicker bot={current} /></div>, slot,
        )}
      </NativeSidebarState>,
    );
  }
  let connection: Promise<() => void> | undefined;
  let disposed = false;
  function attach() {
    const trigger = root!.querySelector<HTMLButtonElement>("[data-chat-composer-main-surface] [data-chat-provider-model-picker]");
    if (!trigger) return slot.remove();
    if (slot.nextElementSibling !== trigger) trigger.before(slot);
    slot.inert = trigger.disabled;
    if (connection) return;
    document.head.append(sheet);
    connection = watchThread({ environmentId, threadId }, url, picker => {
      if (!disposed) render(picker);
    });
  }
  const observer = new MutationObserver(attach);
  document.head.append(fit);
  root.before(host);
  host.append(root);
  const unmount = () => {
    disposed = true;
    observer.disconnect();
    void connection?.then(disconnect => disconnect());
    slot.remove();
    sheet.remove();
    shell.unmount();
    fit.remove();
    host.replaceWith(root);
  };
  try {
    flushSync(() => render());
    if (!shadow.querySelector("[data-wink-inner-slot] slot")) throw new Error("Missing native slot");
    observer.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ["disabled"] });
    attach();
    return unmount;
  } catch (error) {
    unmount();
    throw error;
  }
}
