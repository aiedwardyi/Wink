import assert from "node:assert/strict";
import type { Page } from "playwright";

export async function latest(page: Page, text: string) {
  const row = page.locator("[data-assistant-citation-source]").getByText(text, { exact: true });
  await row.waitFor();
  await page.waitForFunction((target) => {
    const replies = [...document.querySelectorAll("[data-assistant-citation-source]")];
    const answer = replies.find((item) => item.textContent?.trim() === target);
    const composer = document.querySelector("[data-chat-composer-main-surface]");
    if (!answer || !composer) return false;
    const box = answer.getBoundingClientRect();
    return box.width > 0 && box.top >= 0 && box.bottom <= composer.getBoundingClientRect().top;
  }, text);
  assert.equal(await row.count(), 1);
}

export function controls(page: Page) {
  const editor = page.getByTestId("composer-editor");
  const button = (name: string | RegExp) => page.getByRole("button", { name });
  async function send(text: string) {
    await editor.click();
    await page.keyboard.insertText(text);
    await editor.press("Enter");
  }
  async function changeModel() {
    await button("gpt-5.4, Medium").click();
    await page.getByText("Show more", { exact: true }).click();
    await page.getByRole("option").filter({ hasText: "gpt-5.5" }).click();
    await page.keyboard.press("Escape");
    await button("gpt-5.5, Medium").waitFor();
  }
  async function queue(text: string) {
    await editor.click();
    await page.keyboard.insertText(text);
    await button("Steer message").click({ modifiers: ["Control"] });
    await page.getByLabel(/Queued message 1 of 1/).waitFor();
  }
  return { send, changeModel, queue, button };
}

export async function earlier(page: Page, text: string) {
  await page.mouse.move(640, 450);
  const first = page.getByText(text, { exact: true });
  // The virtual list preserves its anchor when the preceding page arrives.
  // Keep scrolling while the native history request and row layout settle.
  const deadline = Date.now() + 8000;
  while (!await first.count() && Date.now() < deadline) {
    await page.mouse.wheel(0, -3000);
    await page.evaluate(() => new Promise<void>(done =>
      requestAnimationFrame(() => requestAnimationFrame(() => done()))));
  }
  await first.scrollIntoViewIfNeeded();
}
