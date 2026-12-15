import { Menu } from "lucide-react";
import { isValidElement, useCallback, useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type ReactElement } from "react";
import { BotAvatar } from "@/components/Avatar";
import { GlobalTooltip } from "@/components/GlobalTooltip";
import { Sidebar } from "@/components/Sidebar";
import { BackNavigation, backDepth, type BackLayer } from "@/lib/back-navigation";
import { DRAWER_BUTTON_LEFT, DRAWER_BUTTON_RIGHT, DRAWER_HEADER_LEFT, DRAWER_HEADER_RIGHT } from "@/lib/drawer-button";
import { focusComposerOnActivation } from "@/lib/focus-composer";
import { useI18n } from "@/lib/i18n";
import { stateForBot } from "@/lib/mascot";
import { shortcutCode, sidebarBotIds } from "@/lib/shortcuts";
import { useSidebarSide } from "@/lib/sidebar-preferences";
import { applySkin, nextSkin, useSkin } from "@/lib/skins";
import { useDrawerSwipe, useIsPhone, usePhoneSwipe } from "@/lib/use-phone-swipe";
import { useStore } from "@/state/store";
import { checkLabMode, type LabMode } from "./shell-mode";

// Sidebar rebuilds its controls when collapsing and when crossing the phone breakpoint.
function useChatOnlySidebar() {
  const { t } = useI18n();
  return useCallback((node: HTMLDivElement | null) => {
    const sidebar = node?.querySelector("aside[data-phone-drawer]");
    if (!sidebar) return;
    const disable = () => {
      for (const button of sidebar.querySelectorAll("button")) {
        if (button.closest("[data-board-button], [data-sidebar-footer], [data-device-switcher]") ||
            button.getAttribute("aria-label") === t("chrome.newOrShare")) {
          button.disabled = true;
        }
      }
    };
    disable();
    const observer = new MutationObserver(disable);
    observer.observe(sidebar, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [t]);
}

function blockRowEdit(event: MouseEvent) {
  if (event.target instanceof Element && event.target.closest("aside[data-phone-drawer] [data-sidebar-row]")) {
    event.preventDefault();
    event.stopPropagation();
  }
}

function useDrawerBack(enabled: boolean, open: boolean, overlay: string | null, close: () => void) {
  const back = useRef<BackNavigation | null>(null);
  useLayoutEffect(() => {
    // The native client owns its route and history.
    if (!enabled) return;
    const navigation = new BackNavigation(window.history);
    back.current = navigation;
    const pop = (event: PopStateEvent) => navigation.pop(backDepth(event.state));
    window.addEventListener("popstate", pop);
    return () => {
      window.removeEventListener("popstate", pop);
      back.current = null;
    };
  }, [enabled]);
  useEffect(() => {
    const layers: BackLayer[] = [];
    if (open) layers.push({ key: "drawer", close });
    if (overlay) layers.push({
      key: "sidebar:" + overlay, close: () => window.dispatchEvent(new Event("orbit:close-sidebar-overlay")),
    });
    back.current?.sync(layers);
  }, [open, overlay, close]);
}

export function WinkShell({ labMode, children }: { labMode: LabMode; children: ReactElement }) {
  checkLabMode(labMode);
  if (!isValidElement(children)) throw new Error("Expected a chat view");
  const { state, dispatch } = useStore();
  const { t } = useI18n();
  const bot = state.bots[0];
  const wink = labMode === "wink";
  const skin = useSkin();
  const phone = useIsPhone();
  const side = useSidebarSide();
  const menu = useRef<HTMLButtonElement>(null);
  const [wanted, setOpen] = useState(false);
  const [overlay, setOverlay] = useState<string | null>(null);
  const open = phone && wanted;
  const chatOnly = useChatOnlySidebar();
  const close = useCallback(() => {
    setOpen(false);
    menu.current?.focus();
  }, []);
  const drawer = useDrawerSwipe(open && !overlay, side, close);
  useDrawerBack(wink, open, overlay, close);
  const stage = usePhoneSwipe(bot?.id, wink, id => dispatch({ type: "select", id }), menu, () => [bot.id]);

  useEffect(() => {
    setOpen(false);
  }, [state.selectedId, state.revealed, phone]);

  useEffect(() => {
    if (!wink) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing || event.repeat || document.querySelector("[data-media-viewer]")) return;
      if (event.altKey && event.shiftKey && !event.metaKey && !event.ctrlKey && event.code === shortcutCode("themeCycle")) {
        event.preventDefault();
        applySkin(nextSkin(skin), "hotkey");
      }
      if (!event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
      const digit = /^(?:Digit|Numpad)([1-9])$/.exec(event.code);
      if (!digit) return;
      const id = sidebarBotIds()[Number(digit[1]) - 1];
      if (!id || id !== bot?.id) return;
      event.preventDefault();
      event.stopPropagation();
      dispatch({ type: "select", id });
      focusComposerOnActivation();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [wink, dispatch, bot?.id, skin]);

  if (!state.hydrated || !bot) return null;
  if (state.bots.length !== 1 || state.groups.length) throw new Error("Expected one isolated conversation");
  return (
    <div ref={chatOnly} className="flex h-full flex-col" data-wink-shell={labMode}
      onContextMenuCapture={blockRowEdit} onDoubleClickCapture={blockRowEdit}>
      {wink && <GlobalTooltip />}
      <div ref={drawer} className="relative flex min-h-0 flex-1">
        <button
          type="button" ref={menu} aria-label={t("chrome.openBotList")} aria-expanded={open}
          onClick={() => setOpen(true)} data-phone-menu data-side={side}
          className={`absolute z-30 rounded-md p-1.5 text-ink-secondary hover:text-ink md:hidden ${side === "right" ? DRAWER_BUTTON_RIGHT : DRAWER_BUTTON_LEFT}`}
        >
          <Menu size={18} />
        </button>
        <div
          aria-hidden data-phone-drawer-scrim
          onMouseDown={event => { if (event.target === event.currentTarget) setOpen(false); }}
          className={`absolute inset-0 z-30 bg-black/50 transition-opacity duration-(--motion-large) ease-entrance motion-reduce:transition-none md:hidden ${open ? "opacity-100" : "pointer-events-none opacity-0"}`}
        />
        <Sidebar open={open} onClose={close} onOverlayChange={setOverlay} />
        <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-clip md:flex-row">
          <div ref={stage} className="relative flex min-h-0 min-w-0 flex-1">
            <div data-phone-chat-page={bot.id} className="flex min-h-0 min-w-0 flex-1">
              {wink ? children : (
                <main className="relative flex h-full min-w-0 flex-1 flex-col bg-app">
                  <div className={`flex min-w-0 items-center gap-2.5 px-5 py-3 max-md:py-1.5 ${side === "right" ? DRAWER_HEADER_RIGHT : DRAWER_HEADER_LEFT}`}>
                    <div className="mx-1.5 my-1 flex size-10 shrink-0 items-center justify-center">
                      <BotAvatar bot={bot} state={stateForBot(bot)} size={28} />
                    </div>
                    <span className="truncate text-[15px] font-semibold text-ink">{bot.name}</span>
                  </div>
                  <div data-wink-inner-slot className="relative flex min-h-0 min-w-0 flex-1">{children}</div>
                </main>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
