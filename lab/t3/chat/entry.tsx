import "./storage";
import { useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { ChatView } from "@/components/ChatView";
import { DesktopCapabilitiesProvider } from "@/components/DesktopCapabilities";
import { GlobalTooltip } from "@/components/GlobalTooltip";
import { applyGeometry, readGeometry } from "@/lib/geometry";
import { applyLocale, I18nProvider } from "@/lib/i18n";
import { applySkin, readSkin } from "@/lib/skins";
import { StoreProvider, useStore, type Bot } from "@/state/store";
import "@/styles.css";

applyLocale("en");
applySkin(readSkin());
applyGeometry(readGeometry());

function Trial() {
  const { state } = useStore();
  const bot: (Bot & { trialMessage?: string | null }) | undefined = state.bots[0];
  const target = bot?.trialMessage ?? (bot && state.acceptedSends[bot.threadId]?.[0]?.sendId);

  // Wink's interrupt POST names the bot. Bind it to the displayed attempt too.
  useLayoutEffect(() => {
    const request = window.fetch;
    window.fetch = (url, init) => {
      if (!target || url !== "/api/bots/" + bot?.id + "/interrupt") return request(url, init);
      const headers = new Headers(init?.headers);
      headers.set("x-trial-message", target);
      return request(url, { ...init, headers });
    };
    return () => { window.fetch = request; };
  }, [target, bot?.id]);

  if (!state.hydrated || !bot) return null;
  return <div className="relative flex h-full min-w-0">
    <GlobalTooltip />
    <ChatView bot={bot} />
  </div>;
}

createRoot(document.getElementById("root")!).render(
  <I18nProvider>
    <DesktopCapabilitiesProvider>
      <StoreProvider><Trial /></StoreProvider>
    </DesktopCapabilitiesProvider>
  </I18nProvider>,
);
