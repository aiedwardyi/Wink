import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { controls } from "../inner/controls.ts";
import { mountInner } from "../inner/mount.ts";
import { withShared } from "./shared.ts";

test("native assistant draws an inline diagram and a chart without file permissions", { timeout: 115000 }, async () => {
  const dir = mkdtempSync(resolve(".omb-scratch/Joined-diagram-"));
  console.log(dir);
  await withShared({
    chatOptions: { sidebar: true }, mountInner,
    async drive({ page }) {
      await page.getByRole("button", { name: "Dismiss", exact: true }).click();
      const { send } = controls(page);
      const assistant = page.locator("[data-assistant-citation-source]");
      const diagram = assistant.locator('[aria-label="Expand diagram"] svg');
      for (const [index, fragment] of [
        "flowchart LR\n  Ask --> Build --> Verify",
        "pie title Example tasks\n  \"Done\" : 7\n  \"Open\" : 3",
      ].entries()) {
        await send("Example\n\n```mermaid\n" + fragment + "\n```");
        try {
          await diagram.nth(index).waitFor({ timeout: 12000 });
          await diagram.nth(index).evaluate(el => el.scrollIntoView({ block: "center", behavior: "instant" }));
          const bounds = await diagram.nth(index).boundingBox();
          assert.ok(bounds && bounds.width > 50 && bounds.height > 20);
          await page.evaluate(() => document.fonts.ready.then(() => {}));
          await assistant.nth(index).screenshot({ path: join(dir, "graph-" + index + ".png"), animations: "disabled" });
          await assistant.getByRole("button", {name:"Show code",exact:true}).last().click();
          await assistant.getByRole("button", {name:"Show diagram",exact:true}).last().click();
          await diagram.nth(index).waitFor();
          console.log("Verified", index, bounds);
        } catch (error) {
          console.log(await assistant.allTextContents());
          await page.screenshot({path:join(dir,"diagnostic.png")});
          throw error;
        }
      }
    },
  });
});
