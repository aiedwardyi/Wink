/**
 * The surfaces CSS cannot reach: on Windows the caption buttons sit in a
 * native overlay the main process paints, and the window's own pages (cold
 * boot, connecting to another PC) are painted there too. Left at the default
 * they stay Midnight-black in a system face on any skin. Sends the stamped
 * skin, its face list, and its danger ink; called after a skin or a language
 * change (Korean drops Geist). Best-effort: a browser tab or an older desktop
 * build has no bridge, and the skin still applies without it.
 */
export function sendDesktopSkin(): void {
  try {
    const skin = document.documentElement.dataset.skin;
    if (!skin || !window.ogb?.applySkin) return;
    const style = document.body ? getComputedStyle(document.body) : undefined;
    void window.ogb.applySkin(skin, style?.fontFamily, style?.getPropertyValue("--color-danger").trim())?.catch(() => undefined);
  } catch {
    /* no bridge */
  }
}
