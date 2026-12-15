import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { applySkin, readSkin } from "./lib/skins";
import { applyGeometry, readGeometry } from "./lib/geometry";
import { applyLocale, readOsLocaleTag, readPreference, resolveLocale } from "./lib/i18n";
import { startColdOpenTiming } from "./lib/cold-open-timing";
import { installRendererErrorReports } from "./lib/error-reports";
import { startPhoneSeen } from "./lib/phone-seen";
import { startTeamActive } from "./lib/team-active";
import { isPhone } from "./lib/phone-swipe";
import { startUsageStats } from "./lib/usage-stats";
import { statsUi } from "./lib/usage-stats-ui";
import "./styles.css";

// A restored frame can request its internal chat route and receive this page.
// Leave it to the parent to reopen the chat, without starting another app.
if (window === window.top) start();

function start() {
  // Before the first paint, not inside a component: stamping the skin during
  // render would show one frame of the default palette first.
  // Locale first: the skin sends the window the face it resolves to, and Korean drops Geist.
  applyLocale(resolveLocale(readPreference(), readOsLocaleTag()));
  applySkin(readSkin());
  applyGeometry(readGeometry());
  // Windows titleBarOverlay covers the top of the renderer; stamp the platform
  // so CSS can reserve a global 32px caption inset before React mounts.
  if (window.ogb?.platform === "win32") document.documentElement.dataset.orbitCaption = "win32";
  // Before render: it strips the click time while App still reads the notification target from the url.
  startColdOpenTiming();
  installRendererErrorReports();
  startPhoneSeen();
  startTeamActive();
  startUsageStats(statsUi, isPhone);

  const root = createRoot(document.getElementById("root")!);
  if (window.location.pathname === "/glasses") {
    void import("./glass/GlassApp").then(({ GlassApp }) =>
      root.render(
        <StrictMode>
          <GlassApp />
        </StrictMode>,
      ),
    );
  } else {
    root.render(
      <StrictMode>
        <App />
      </StrictMode>,
    );
  }
}
