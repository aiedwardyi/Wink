// Adapted from T3 Code v0.1.16 GitHubStarPrompt.tsx (lab/t3/T3-LICENSE).
const SENT = "wink.github-star.sent";
const DISMISSED = "wink.github-star.dismissed";
let eligible = false;

export function recordPromptSent() {
  if (eligible) return;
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
