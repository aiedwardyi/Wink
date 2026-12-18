// node scripts/test-model-churn.mjs [--switches 48] [--strict]
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { startVitest } from "vitest/node";

const { values } = parseArgs({ options: { switches: { type: "string" }, strict: { type: "boolean" } } });
if (values.switches !== undefined) process.env.OMB_SWITCHES = values.switches;
if (values.strict) process.env.OMB_CHURN_STRICT = "1";

// Resolve before Vitest redirects the user's home and browser cache.
const require = createRequire(import.meta.url);
for (const path of ["playwright", join(dirname(process.execPath), "node_modules/playwright"), join(process.env.APPDATA ?? "", "npm/node_modules/playwright")]) {
  if (process.env.PLAYWRIGHT) break;
  try { process.env.PLAYWRIGHT = require.resolve(path); } catch { /* optional */ }
}
if (process.env.LOCALAPPDATA) process.env.PLAYWRIGHT_BROWSERS_PATH ||= join(process.env.LOCALAPPDATA, "ms-playwright");
const files = ["server/model-churn.e2e.test.ts"];
if (process.env.PLAYWRIGHT && existsSync(require(process.env.PLAYWRIGHT).chromium.executablePath())) {
  files.push("scripts/model-churn.browser.test.mjs");
} else console.warn("UI timing unavailable. Install Playwright and Chromium to include it.");
await startVitest("test", files, { run: true, reporters: ["verbose"] });
