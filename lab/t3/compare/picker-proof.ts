import assert from "node:assert/strict";
import type { Locator, Page } from "playwright";

const composer = "[data-chat-composer-main-surface]";
const chip = (page: Page) => page.locator(composer + " button:has([data-model-label])");
const quick = (page: Page) => page.locator("[data-quick-model-picker][role=dialog]");

function press(control: Locator) {
  return (control.page().viewportSize()?.width ?? Infinity) <= 600 ? control.tap() : control.click();
}

export async function selected(page: Page, model: string) {
  await chip(page).filter({ hasText: model }).waitFor();
  assert.equal(await page.locator("[data-model-label]").count(), 1);
  assert.equal(await page.locator("[data-chat-provider-model-picker]:visible").count(), 0);
  assert.equal(await chip(page).locator("[data-model-label]").innerText(), model);
  assert.match(await chip(page).locator("[data-model-effort]").innerText(), /^\s*Med(ium)?$/);
}

export async function openQuick(page: Page) {
  await press(chip(page));
  await quick(page).waitFor();
  const models = quick(page).locator("[data-quick-model]");
  assert.deepEqual(await models.evaluateAll(nodes => nodes.map(node => node.getAttribute("data-quick-model"))),
    ["gpt-5.4", "gpt-5.5"]);
  const level = quick(page).locator("[data-quick-effort]");
  assert.equal(await level.getAttribute("data-quick-effort"), "medium");
  assert.equal(await level.getAttribute("aria-checked"), "true");
}

export async function closeQuick(page: Page) {
  await page.keyboard.press("Escape");
  await quick(page).waitFor({ state: "hidden" });
}

export async function choose(page: Page, model: string, keepOpen = false) {
  const option = quick(page).locator('[data-quick-model="' + model + '"]');
  await press(option);
  await selected(page, model);
  assert.equal(await option.getAttribute("aria-checked"), "true");
  if (!keepOpen) await closeQuick(page);
}

export async function checkStyles(page: Page) {
  for (const style of ["list", "dial", "chart", "quick"]) {
    const picker = page.locator("[data-model-picker-content]");
    await picker.locator("[data-picker-style-button]").click();
    const strip = page.locator('[data-picker-style-strip]:not([data-closing])');
    await strip.locator('[data-picker-style="' + style + '"]').click();
    await picker.locator('[data-picker-view="' + style + '"]').waitFor();
    if (style !== "quick") await picker.locator("[data-model-cell]").first().waitFor();
  }
}

export async function checkLayout(page: Page, action: "Submit message" | "Stop generation" | "idle") {
  const layout = await page.locator(composer).evaluate((node, action) => {
    const rect = (selector: string) => {
      const item = document.querySelector<HTMLElement>(selector)!;
      const { left, top, right, bottom, width, height } = item.getBoundingClientRect();
      const center = document.elementFromPoint(left + width / 2, top + height / 2);
      return { left, top, right, bottom, reachable: item.contains(center) };
    };
    const draft = action === "Submit message" ? rect('[data-testid="composer-editor"]') : null;
    const trigger = rect("[data-wink-picker] button");
    const button = action !== "idle" ? rect('button[aria-label="' + action + '"]') : null;
    const panel = rect("[data-quick-model-picker]");
    const contents = Array.from(document.querySelectorAll("[data-quick-model], [data-quick-effort], [data-quick-saves]"));
    const visible = contents.every(item => {
      const box = item.getBoundingClientRect();
      return box.left >= panel.left && box.right <= panel.right && box.top >= panel.top && box.bottom <= panel.bottom;
    });
    const surface = node.getBoundingClientRect();
    const inside = [draft, trigger, button].every(box => !box || (box.left >= surface.left && box.right <= surface.right &&
      box.top >= surface.top && box.bottom <= surface.bottom && box.reachable));
    const apart = (a: typeof trigger, b: typeof trigger) =>
      a.bottom <= b.top || b.bottom <= a.top || a.right <= b.left || b.right <= a.left;
    return {
      draft, trigger, button, panel, inside, clear: (!draft || apart(trigger, draft)) && (!button || apart(trigger, button)),
      fits: visible && panel.left >= 0 && panel.right <= innerWidth && panel.top >= 0 && panel.bottom <= surface.top &&
        surface.bottom <= innerHeight && document.documentElement.scrollWidth <= innerWidth,
    };
  }, action);
  assert.ok(layout.fits && layout.inside && layout.clear && layout.panel.reachable, JSON.stringify(layout));
  return layout;
}
