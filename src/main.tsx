import "./lib/random-uuid";
import "./lib/notify";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { applySkin, readSkin } from "./lib/skins";
import { applyGeometry, readGeometry } from "./lib/geometry";
import { applyLocale, readOsLocaleTag, readPreference, resolveLocale } from "./lib/i18n";
import { startColdOpenTiming } from "./lib/cold-open-timing";
import { installRendererErrorReports } from "./lib/error-reports";
import { startFocusRing } from "./lib/focus-ring";
import { startPhoneSeen } from "./lib/phone-seen";
import { startTeamActive } from "./lib/team-active";
import { isPhone } from "./lib/phone-swipe";
import { guardStorage } from "./lib/sign-in-stamp";
import { startStatsJourney, startUsageStats } from "./lib/usage-stats";
import { statsUi } from "./lib/usage-stats-ui";
import "./styles.css";

guardStorage();
// Resolve the locale before sending the skin font to the window. Korean drops Geist.
applyLocale(resolveLocale(readPreference(), readOsLocaleTag()));
applySkin(readSkin());
applyGeometry(readGeometry());
// Windows titleBarOverlay covers the top of the renderer; stamp the platform
// so CSS can reserve a global 32px caption inset before React mounts.
// macOS paints its window buttons over the page's corner; headers clear it there.
const platform = window.ogb?.platform;
if (platform === "win32" || platform === "darwin") document.documentElement.dataset.orbitCaption = platform;
// Before render: it strips the click time while App still reads the notification target from the url.
startColdOpenTiming();
installRendererErrorReports();
startFocusRing();
startPhoneSeen();
startTeamActive();
startStatsJourney();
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
