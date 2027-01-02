// A page whose <html> or <body> has class "wink" gets the page kit; the pane hands it the active skin through the frame URL.
export const PAGE_THEME = {
  bg: "app",
  surface: "card",
  line: "hairline",
  ink: "ink",
  muted: "ink-secondary",
  accent: "accent",
  "accent-ink": "accent-ink",
  good: "success",
  warn: "warning",
  bad: "danger",
} as const;

/** The skin as frame URL params; empty when no skin is painted. */
export function pageTheme(style: { getPropertyValue(name: string): string; colorScheme: string }): string {
  const params = new URLSearchParams();
  for (const [name, token] of Object.entries(PAGE_THEME)) {
    const value = style.getPropertyValue(`--color-${token}`).trim();
    if (value) params.set(name, value);
  }
  if (!params.has("bg")) return "";
  params.set("scheme", style.colorScheme === "light" ? "light" : "dark");
  const font = style.getPropertyValue("--font-sans").trim();
  const radius = style.getPropertyValue("--radius-lg").trim();
  if (font) params.set("font", font);
  if (radius) params.set("radius", radius);
  return params.toString();
}
