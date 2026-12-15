import { createRoot } from "react-dom/client";
import { Onboarding } from "@/components/Onboarding";
import { request } from "@/lib/api-request";
import { applyGeometry } from "@/lib/geometry";
import { applyLocale, I18nProvider } from "@/lib/i18n";
import { applySkin } from "@/lib/skins";
import "@/styles.css";

if (location.hostname !== "127.0.0.1" || window.ogb || window.top !== window) throw new Error("Expected an isolated page");
const post = (path: string) => request(path, { method: "POST", body: "{}" });
Object.assign(window, {
  ogb: {
    platform: "win32",
    async openEngineInstall(id: string) {
      if (id !== "codex") throw new Error("Unsupported installation");
      await post("/api/instances/codex/install");
      return "running";
    },
  },
});

applyLocale("en");
applySkin("precision-arcade");
applyGeometry("soft");
createRoot(document.getElementById("root")!).render(
  <I18nProvider>
    <Onboarding onDone={() => void post("/api/setup/finish").catch(() => location.reload())} />
  </I18nProvider>,
);
