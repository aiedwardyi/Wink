import { settings } from "./fixture";
import { createRoot } from "react-dom/client";
import { applyGeometry } from "@/lib/geometry";
import { applySkin } from "@/lib/skins";
import { applyLocale, I18nProvider, persistPreference } from "@/lib/i18n";
import { Onboarding } from "@/components/Onboarding";
import { SettingsModal } from "@/components/SettingsModal";
import "@/styles.css";

const options = new URLSearchParams(location.search);
const locale = options.get("lang") === "ko" ? "ko" : "en";
persistPreference(locale);
applyLocale(locale);
applySkin(options.get("theme") === "light" ? "precision-arcade-light" : "precision-arcade");
applyGeometry("soft");
createRoot(document.getElementById("root")!).render(
  <I18nProvider>
    {settings ? <SettingsModal /> : <Onboarding onDone={() => location.reload()} />}
  </I18nProvider>,
);
