// T3's client reconnects when its socket closes, and trusts a connection again once it has held for 30 seconds
// (packages/client-runtime/src/connection/supervisor.ts, BACKOFF_RESET_AFTER_MS).
const settled = 30000;

/**
 * One live connection that opens again when it drops. A drop opens it once. If that fails, or the new connection
 * drops at once, `lost` ends what was running and the next request opens it instead.
 * @param {{open: (requested: boolean) => Promise<void>, lost: (error: Error) => void}} options
 */
export function createLink({ open, lost }) {
  let opening, broken, stopped, since;
  let live = false, automatic = false;

  function run(requested) {
    broken = undefined;
    return opening = (async () => {
      await open(requested);
      if (broken) throw broken;
      live = true;
      automatic = !requested;
      since = Date.now();
    })().finally(() => { opening = undefined; });
  }

  function dropped(error) {
    if (stopped) return;
    if (opening) broken ??= error;
    if (!live) return;
    live = false;
    if (automatic && Date.now() - since < settled) return lost(error);
    run(false).catch(() => { if (!stopped) lost(error); });
  }

  async function ready() {
    if (opening) await opening.catch(() => {});
    if (stopped) throw new Error("T3 session closed");
    if (!live) await (opening ?? run(true));
  }

  return { ready, dropped, stop() { stopped = true; } };
}
