import { registerHooks } from "node:module";

import { createLiveSyncWire as wire, type LiveSyncWireHost } from "../wire.ts";
export { isLiveSyncPath } from "../wire.ts";

// Only the account and the addresses are fixtures. Both servers still sign and verify the live link.
export function createLiveSyncWire(host: LiveSyncWireHost) {
  let online = true;
  let legacy = false;
  const sync = wire({
    ...host,
    get onDecision() { return legacy ? undefined : host.onDecision; },
    ownerSub: () => "test-owner",
    peerUrls: () => online ? [`http://127.0.0.1:${process.env.TEST_PEER_PORT}`] : [],
    receiverOptions: { allowInsecureHttp: true },
  });
  process.on("message", message => {
    if (message !== "link" && message !== "unlink" && message !== "legacy") return;
    online = message !== "unlink";
    legacy = message === "legacy";
    sync.recheck();
    process.send?.({ link: sync.peers()[0]?.state ?? "offline" });
  });
  return sync;
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context);
    return resolved.url.endsWith("/server/live-sync/wire.ts") && context.parentURL?.endsWith("/server/index.ts")
      ? { ...resolved, url: import.meta.url } : resolved;
  },
});
