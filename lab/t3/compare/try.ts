import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import type { Page } from "playwright";
import { mountInner } from "../inner/mount.ts";
import { controls, latest } from "../inner/controls.ts";
import { render } from "../setup/preview.mjs";
import { withShared } from "./shared.ts";
import { bubble, settled, submit } from "./proof.ts";

async function check(wink: Page, native: Page, setup: Page) {
  assert.equal((await fetch(wink.url(), { redirect: "error" })).status, 403);
  const session = await fetch(new URL("/api/auth/session", native.url()), { redirect: "error" });
  assert.ok([401, 403].includes(session.status) || (session.ok && (await session.json()).authenticated === false));
  assert.notEqual(wink.context(), native.context());
  assert.notEqual(native.context(), setup.context());
  assert.notEqual(setup.context(), wink.context());
  await setup.locator('[aria-labelledby="onboarding-title"] button').first().click();
  await setup.locator('[data-engine-connect="claude"]').waitFor();
  await native.getByRole("button", { name: "Dismiss", exact: true }).click();
  await Promise.all([submit(wink, "Check the draft."), controls(native).send("Check the title.")]);
  await Promise.all([settled(wink, "reply Check the draft."), latest(native, "reply Check the title.")]);
  assert.equal(await wink.getByText("reply Check the title.", { exact: true }).count(), 0);
  assert.equal(await native.getByText("reply Check the draft.", { exact: true }).count(), 0);
  await Promise.all([submit(wink, "Draft the report for Friday."), controls(native).send("Draft the report for Friday.")]);
  await Promise.all([bubble(wink, "bot", "Checking the schedule.").waitFor(), latest(native, "Checking the schedule.")]);
  await Promise.all([submit(wink, "Use Monday instead."), controls(native).send("Use Monday instead.")]);
  await Promise.all([settled(wink, "The report is due Monday."), latest(native, "The report is due Monday.")]);
  await wink.getByRole("log").getByText("Steer", { exact: true }).waitFor();
  console.log("Both guarded chats answered independently and accepted Monday. Anonymous access denied. Setup opened the simulated engine list.");
}

const mode = process.argv[2];
if ((mode !== "preview" && mode !== "preview-check") || !process.env.WINK_VERIFY_ROOT ||
    process.env.WINK_VERIFY_ROOT !== process.env.USERPROFILE || process.env.HOME !== process.env.USERPROFILE ||
    process.env.OMB_DATA_DIR !== process.env.USERPROFILE + "\\OMB_DATA_DIR") {
  throw new Error("Use the isolated trial launcher");
}
const preview = await render(false);
let disposed = "";
const closed = (page: Page) => page.isClosed() ? Promise.resolve()
  : new Promise<void>(done => page.once("close", () => done()));
try {
  await withShared({
    mode, mountInner, chatOptions: { sidebar: true },
    afterClose(root) { disposed = root; },
    async drive({ wink, page }) {
      const context = await wink.context().browser()!.newContext({
        viewport: null, serviceWorkers: "block", permissions: [], acceptDownloads: false, locale: "en-US",
      });
      try {
        await context.routeWebSocket("**/*", ws => ws.close());
        await context.route("**/*", route => {
          const req = route.request();
          const url = new URL(req.url());
          if (url.origin !== new URL(preview.url).origin || req.method() !== "GET" ||
              url.pathname.startsWith("/api/")) return route.abort();
          return route.continue();
        });
        const setup = await context.newPage();
        await setup.goto(preview.url);
        await setup.locator('[aria-labelledby="onboarding-title"] button').first().waitFor();
        if (mode === "preview-check") return await check(wink, page, setup);
        console.log("Close the three preview windows when finished. Leave this console open until then.");
        await Promise.all([closed(wink), closed(page), closed(setup)]);
      } finally {
        await context.close();
      }
    },
  });
} finally {
  await preview.close();
}
assert.ok(disposed && !existsSync(disposed), "Disposable chat folder was not cleared");
console.log("Test session closed and discarded.");