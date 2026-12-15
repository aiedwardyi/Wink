import type { LocaleId } from "./i18n";

// The chat listens for storage events from other documents on this origin.
// Update it before the first page opens, and keep both mounted pages in sync.
const key = "t3code:client-settings:v1";

export function syncChatLanguage(language: LocaleId) {
  try {
    const settings = JSON.parse(localStorage.getItem(key) ?? "{}");
    if (!settings || typeof settings !== "object" || Array.isArray(settings) || settings.language === language) return;
    localStorage.setItem(key, JSON.stringify({ ...settings, language }));
  } catch {
    // Keep chat usable if storage is disabled or the saved settings are unreadable.
  }
}
