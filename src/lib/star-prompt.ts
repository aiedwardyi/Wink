// Adapted from T3 Code v0.1.16 GitHubStarPrompt.tsx (lab/t3/T3-LICENSE).
const SENT = "wink.github-star.sent";
const DISMISSED = "wink.github-star.dismissed";
const activity = ["pointerdown", "keydown", "wheel", "focus"] as const;
let eligible = false;
let dismissed = false;
let shown = false;

export function recordPromptSent() {
  if (dismissed || shown || eligible) return;
  try {
    if (localStorage.getItem(DISMISSED)) return;
    const sent = Number(localStorage.getItem(SENT)) + 1;
    localStorage.setItem(SENT, String(sent));
    if (sent > 5) {
      eligible = true;
      window.dispatchEvent(new Event("wink:star-ready"));
    }
  } catch { /* Skip the invitation without persistent storage. */ }
}

export function dismissStar() {
  dismissed = true;
  try { localStorage.setItem(DISMISSED, "true"); } catch { /* Remember for this session. */ }
}

export function watchStarPrompt(show: (open: boolean) => void) {
  if (dismissed || shown) return;
  let timer: number | undefined;
  const stop = () => {
    window.clearTimeout(timer);
    window.removeEventListener("wink:star-ready", start);
    for (const type of activity) window.removeEventListener(type, restart, true);
  };
  const sync = () => {
    try { if (localStorage.getItem(DISMISSED)) dismissed = true; }
    catch { dismissed = true; }
    if (dismissed) {
      stop();
      show(false);
    }
  };
  const restart = () => {
    window.clearTimeout(timer);
    timer = window.setTimeout(() => {
      if (!document.hasFocus() || document.activeElement?.matches("iframe, webview")) return;
      stop();
      sync();
      if (dismissed || shown) return;
      shown = true;
      show(true);
    }, 30_000);
  };
  const start = () => {
    for (const type of activity) window.addEventListener(type, restart, { capture: true, passive: true });
    restart();
  };
  if (eligible) start();
  else window.addEventListener("wink:star-ready", start);
  window.addEventListener("storage", sync);
  return () => {
    stop();
    window.removeEventListener("storage", sync);
  };
}
