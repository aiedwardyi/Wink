import { catalogs } from "./i18n-catalog";
import type { LocaleId } from "./i18n";

// The chat listens for storage events from other documents on this origin.
// Update it before the first page opens, and keep both mounted pages in sync.
const key = "t3code:client-settings:v1";

// Work headings arrive with the run, outside the page's language file.
let current: LocaleId = "en";
const changes = new EventTarget();

export function onChatLanguageChange(refresh: () => void, signal: AbortSignal) {
  changes.addEventListener("change", refresh, { signal });
}

export function workHeading(kind: string, source: string) {
  if (kind === "notification" && source === "Resumed thread") return catalogs[current]["chat.workResumed"];
  if (kind === "error" && source === "Provider error") return catalogs[current]["chat.engineError"];
}

export function syncChatLanguage(language: LocaleId) {
  if (language !== current) {
    current = language;
    changes.dispatchEvent(new Event("change"));
  }
  try {
    const settings = JSON.parse(localStorage.getItem(key) ?? "{}");
    if (!settings || typeof settings !== "object" || Array.isArray(settings) || settings.language === language) return;
    localStorage.setItem(key, JSON.stringify({ ...settings, language }));
  } catch {
    // Keep chat usable if storage is disabled or the saved settings are unreadable.
  }
}
