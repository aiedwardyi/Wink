import { winkMode } from "./shell-mode";
import "./storage";
import { useLayoutEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { ChatView } from "@/components/ChatView";
import { CommandPalette } from "@/components/CommandPalette";
import { DesktopCapabilitiesProvider } from "@/components/DesktopCapabilities";
import { GlobalTooltip } from "@/components/GlobalTooltip";
import { applyGeometry, readGeometry } from "@/lib/geometry";
import { applyLocale, I18nProvider } from "@/lib/i18n";
import { applySkin, readSkin } from "@/lib/skins";
import { StoreProvider, useStore, type Bot } from "@/state/store";
import { WinkShell } from "./shell";
import "@/styles.css";

applyLocale("en");
applySkin(readSkin());
applyGeometry(readGeometry());

function WinkChat() {
  const [palette, setPalette] = useState(false);
  const { state } = useStore();
  const bot: (Bot & { trialMessage?: string | null }) | undefined = state.bots[0];
  const target = bot?.trialMessage ?? (bot && state.acceptedSends[bot.threadId]?.[0]?.sendId);

  // Wink's interrupt POST names the bot. Bind it to the displayed attempt too.
  useLayoutEffect(() => {
    const request = window.fetch;
    window.fetch = (url, init) => {
      if (winkMode && (url === "/api/joined/rooms" || url === "/api/bot-trash" ||
          (url === "/api/config" && init?.method === "PATCH"))) {
        return Promise.reject(new Error("Unavailable in the isolated chat"));
      }
      if (!target || url !== "/api/bots/" + bot?.id + "/interrupt") return request(url, init);
      const headers = new Headers(init?.headers);
      headers.set("x-trial-message", target);
      return request(url, { ...init, headers });
    };
    return () => { window.fetch = request; };
  }, [target, bot?.id]);

  if (!state.hydrated || !bot) return null;
  if (winkMode === "wink") return (
    <WinkShell labMode={winkMode}>
      <>
        <ChatView bot={bot} focusComposerBlocked={palette} findBlocked={palette} />
        <CommandPalette onOpenChange={setPalette} />
      </>
    </WinkShell>
  );
  return <div className="relative flex h-full min-w-0">
    <GlobalTooltip />
    <ChatView bot={bot} />
  </div>;
}

export const chatRoot = createRoot(document.getElementById("root")!);
chatRoot.render(
  <I18nProvider>
    <DesktopCapabilitiesProvider>
      <StoreProvider><WinkChat /></StoreProvider>
    </DesktopCapabilitiesProvider>
  </I18nProvider>,
);
