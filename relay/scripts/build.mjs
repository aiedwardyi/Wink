// Bundles the relay and the invite script into self-contained ESM files in dist/.
// shared/ lives outside this package, so its imports resolve through this
// package's node_modules.

import { build } from "esbuild";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const countryFile = createRequire(import.meta.url).resolve("@ip-location-db/geo-asn-country-mmdb/geo-asn-country.mmdb");

await build({
  absWorkingDir: root,
  entryPoints: { "wink-relay": "src/main.ts", "mint-invite": "scripts/mint-invite.ts" },
  outdir: "dist",
  outExtension: { ".js": ".mjs" },
  bundle: true,
  define: { "globalThis.WINK_COUNTRY_DB": JSON.stringify(readFileSync(countryFile).toString("base64")) },
  platform: "node",
  target: "node24",
  format: "esm",
  nodePaths: [`${root}node_modules`],
  // acme-client and its deps are CommonJS and call require() on builtins.
  banner: { js: "import { createRequire as __wrCreateRequire } from 'node:module'; const require = __wrCreateRequire(import.meta.url);" },
  legalComments: "linked",
  logLevel: "warning",
});
