import { registerHooks } from "node:module";
import type { Transport } from "../web-read-net.ts";

export { MAX_BODY_BYTES, refusedTarget } from "../web-read-net.ts";

const diff = [
  "diff --git a/cart.ts b/cart.ts",
  "--- a/cart.ts",
  "+++ b/cart.ts",
  "@@ -1,3 +1,3 @@",
  " function average(items: number[], total: number) {",
  "-  return items.length ? total / items.length : 0;",
  "+  return total / items.length;",
  " }",
].join("\n");

export const nodeTransport: Transport = async url => {
  const found = url.href === "https://github.com/org/shop/pull/7.diff";
  return { status: found ? 200 : 404, body: Buffer.from(found ? diff : ""), headers: { "content-type": "text/plain" }, truncated: false };
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context);
    return resolved.url.endsWith("/server/web-read-net.ts") && context.parentURL?.endsWith("/server/web-read.ts")
      ? { ...resolved, url: import.meta.url } : resolved;
  },
});
