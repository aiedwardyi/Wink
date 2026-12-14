import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import type { Page } from "playwright";
import { controls, latest } from "../inner/controls.ts";
import { mountInner } from "../inner/mount.ts";
import { bubble, interrupt, stop, submit } from "./proof.ts";
import { withShared } from "./shared.ts";

test("both trial chats keep the Wink sidebar and interrupted text on the same T3 host", { timeout: 140000 }, async () => {
  const dir = mkdtempSync(resolve(".omb-scratch/Joined-display-"));
  console.log(dir);
  const errors: string[] = [];
  async function picture(page: Page, name: string) {
    await page.evaluate(() => document.fonts.ready.then(() => {}));
    await page.screenshot({ path: join(dir, name + ".png"), animations: "disabled" });
  }
  await withShared({
    chatOptions: { sidebar: true }, mountInner,
    async drive({ page, wink, openInner }) {
      for (const view of [page, wink]) {
        view.on("pageerror", error => errors.push(error.message));
      }
      await page.getByRole("button", { name: "Dismiss", exact: true }).click();
      assert.equal(await page.locator('[data-wink-shell="native"]').count(), 1);
      assert.equal(await wink.locator('[data-wink-shell="wink"]').count(), 1);
      const { send, button, changeModel, queue } = controls(page);
      const partial = "The draft is still in progress.";
      await Promise.all([submit(wink, "Stop this draft."), send("Draft the report for Friday.")]);
      await Promise.all([bubble(wink, "bot", partial).waitFor(), latest(page, "Checking the schedule.")]);
      await send("Use Monday instead.");
      await latest(page, "The report is due Monday.");
      await button("Stop generation").waitFor({ state: "hidden" });
      await changeModel();
      await send("Pause for review.");
      await latest(page, "Review underway.");
      await queue("Check the closing paragraph.");
      await page.getByText(/gpt-5\.4 → gpt-5\.5/).first().waitFor();
      const borders = await page.locator("[data-timeline-row-kind]").evaluateAll(nodes => nodes.flatMap(node => {
        const kind = node.getAttribute("data-timeline-row-kind");
        if (kind !== "message" && kind !== "working") return [];
        const outer = [node, ...node.children];
        return outer.flatMap(el => {
          const style = getComputedStyle(el);
          return [style.borderTopWidth, style.borderBottomWidth].some(width => Number.parseFloat(width) > 0)
            ? [kind + ":" + el.tagName] : [];
        });
      }));
      assert.deepEqual(borders, [], "Only T3's own model divider may cross the conversation");
      const model = page.getByText("gpt-5.4 → gpt-5.5", { exact: true }).first();
      assert.equal(await model.evaluate(node => {
        const row = node.parentElement?.parentElement;
        return row?.querySelectorAll(':scope > span[aria-hidden="true"]').length;
      }), 2);
      await picture(page, "native");
      await picture(wink, "wink");
      assert.equal(await page.getByText(partial, { exact: true }).count(), 0);
      await button("Stop generation").click();
      await button("Stop generation").waitFor({ state: "hidden" });
      await page.getByText(/Run interrupted/).last().waitFor();
      await page.getByText("Review underway.", { exact: true }).waitFor();
      await wink.locator(stop).waitFor();
      await interrupt(wink);
      await wink.getByText("Stopped", { exact: true }).waitFor();
      await wink.reload();
      await bubble(wink, "bot", partial).waitFor();
      await page.reload();
      await page.locator('[data-wink-shell="native"]').waitFor();
      await page.getByText("Review underway.", { exact: true }).waitFor();
      await picture(page, "reopened");
      const phone = (await openInner(390)).page;
      await phone.getByRole("button", { name: "Dismiss", exact: true }).click();
      await phone.getByText("Review underway.", { exact: true }).waitFor();
      await phone.locator('[data-wink-shell="native"]').waitFor();
      await picture(phone, "phone");
      assert.equal(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      for (const view of [phone, page]) {
        const fits = await view.locator("[data-chat-composer-main-surface]").evaluate(node => {
          const { bottom, left, right } = node.getBoundingClientRect();
          const slot = document.querySelector("[data-wink-display]")?.shadowRoot?.querySelector("[data-wink-inner-slot]");
          return !!slot && bottom <= innerHeight && left >= 0 && right <= innerWidth &&
            (document.querySelector('[data-slot="sidebar-wrapper"]')?.clientHeight ?? Infinity) <= slot.clientHeight;
        });
        assert.ok(fits, "Composer must fit inside the Wink chat area");
      }
      assert.deepEqual(errors, []);
    },
  });
});
