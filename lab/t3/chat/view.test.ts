import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import type { Page } from "playwright";
import { pictureContext, shootPicture } from "../../../.claude/skills/verify-wink/picture-shots.mjs";
import { bubble, composer, evidence, interrupt, settled, stop, submit, switchModel } from "../compare/proof.ts";
import { withChat } from "./browser.ts";
import { eventFixture } from "./fixture.ts";

const shots = mkdtempSync(".omb-scratch/T3-VIEW-1214-ui-");
console.log("Pinned T3, scripted providers", shots);
const dividers = (page: Page) => page.getByRole("log").getByRole("separator");
const steering = (page: Page) => page.getByRole("log").getByText("Steer", { exact: true });
const action = (page: Page) => page.getByRole("button", { name: /Steer/ });
const change = "gpt-5.4 → gpt-5.5";

test("ChatView ties a model change and a steer to their delivered prompts", { timeout: 120000 }, async () => {
  const proof = evidence(shots, "codex");
  await proof.run(async openPage => {
    const desktop = await openPage(pictureContext(), proof.observe);
    const opening = "Check the date.";
    const friday = "Draft the report for Friday.";
    const monday = "Use Monday instead.";
    const review = "Pause for review.";
    const next = "마감일을 알려 주세요.";
    await submit(desktop, opening);
    await settled(desktop, "reply " + opening);
    await submit(desktop, "Stop this draft.");
    await bubble(desktop, "bot", "still in progress").waitFor();
    assert.equal(await dividers(desktop).count(), 0);
    await switchModel(desktop);
    await desktop.reload();
    await bubble(desktop, "bot", "still in progress").waitFor();
    await desktop.locator(composer).fill(friday);
    assert.equal(await action(desktop).count(), 0);
    assert.equal(await dividers(desktop).count(), 0);
    await desktop.locator(composer).fill("");
    await interrupt(desktop);
    await desktop.getByText("Stopped", { exact: true }).waitFor();
    assert.equal(await dividers(desktop).count(), 0);

    const first = await submit(desktop, friday);
    await bubble(desktop, "bot", "Checking the schedule.").waitFor();
    assert.deepEqual(await dividers(desktop).allTextContents(), [change]);
    assert.equal(await steering(desktop).count(), 0);
    const follow = await submit(desktop, monday);
    assert.equal(proof.receipts.at(-1)?.delivery, "steered");
    assert.equal(proof.receipts.at(-1)?.runId, proof.receipts.at(-2)?.runId);
    const queued = await submit(desktop, review, "Control+Enter");
    assert.equal(proof.receipts.at(-1)?.delivery, "queued");
    await bubble(desktop, "user", review).waitFor();
    assert.equal(await bubble(desktop, "user", review).getByText("Steer").count(), 0);
    assert.deepEqual(await dividers(desktop).allTextContents(), [change]);
    const partial = "Review underway.";
    await bubble(desktop, "bot", partial).waitFor();
    const attempt = (id: string) => proof.events.find(event => event.messageId === id && event.type === "delta")?.attemptId;
    assert.ok(attempt(first));
    assert.equal(attempt(first), attempt(follow));
    assert.deepEqual(proof.provider().filter(row => row.input).map(row => [row.method, row.input, row.model]), [
      ["turn/start", opening, "gpt-5.4"], ["turn/start", "Stop this draft.", "gpt-5.4"],
      ["turn/start", friday, "gpt-5.5"], ["turn/steer", monday, undefined], ["turn/start", review, "gpt-5.5"],
    ]);
    assert.ok(proof.provider().filter(row => row.method === "turn/start").every(row => row.requestedEffort === "medium"));

    async function checkRows(page: Page) {
      assert.deepEqual(await dividers(page).allTextContents(), [change]);
      assert.equal(await dividers(page).evaluate(node => node.closest("[data-mid]")?.getAttribute("data-mid")), first);
      assert.equal(await steering(page).evaluate(node => node.closest("[data-mid]")?.getAttribute("data-mid")), follow);
      assert.equal(await bubble(page, "user", monday).locator("[data-orbit-message-content]").innerText(), monday);
      assert.equal(await page.locator(`[data-mid="${queued}"]`).count(), 1);
    }
    const compact = await openPage({ ...pictureContext(360), viewport: { width: 360, height: 640 } }, proof.observe);
    await bubble(compact, "bot", partial).waitFor();
    assert.equal(await bubble(compact, "user", "Stop this draft.").count(), 0);
    await checkRows(compact);
    await proof.capture(compact, "change at the edge of the phone window");
    await compact.getByRole("button", { name: "Show earlier messages" }).click();
    await bubble(compact, "user", "Stop this draft.").waitFor({ state: "attached" });
    await checkRows(compact);
    await compact.context().close();
    const touchPage = await openPage({ ...pictureContext(360), viewport: { width: 360, height: 640 } }, proof.observe);
    await bubble(touchPage, "bot", partial).waitFor();
    assert.equal(await bubble(touchPage, "user", "Stop this draft.").count(), 0);
    const historyButton = touchPage.getByRole("button", { name: "Show earlier messages" });
    await historyButton.evaluate(button => {
      button.addEventListener("click", () => document.documentElement.dataset.historyClick = "yes", { once: true });
    });
    await historyButton.tap();
    assert.equal(await touchPage.locator("html").getAttribute("data-history-click"), "yes");
    await bubble(touchPage, "user", "Stop this draft.").waitFor({ state: "attached" });
    await checkRows(touchPage);
    await proof.capture(touchPage, "earlier history expanded by touch");
    await touchPage.context().close();

    for (const [width, font] of [[undefined, ""], [360, ""], [392, ""], [392, "Verdana"]] as const) {
      const page = width ? await openPage(pictureContext(width), proof.observe) : desktop;
      await bubble(page, "bot", partial).waitFor();
      await page.locator(stop).waitFor();
      const earlier = page.getByRole("button", { name: "Show earlier messages" });
      if (await earlier.count()) await earlier.click();
      const prompt = bubble(page, "user", friday);
      await prompt.waitFor();
      await page.locator(composer).fill(next);
      await page.mouse.move((width ?? 1440) / 2, 300);
      await page.mouse.wheel(0, (await prompt.boundingBox())!.y - 265);
      await page.mouse.move(5, 5);
      await page.waitForFunction(id => {
        const top = document.querySelector(`[data-mid="${id}"] [data-orbit-message]`)?.getBoundingClientRect().top;
        return top && top > 170 && top < 380;
      }, first);
      const name = width ? "phone-" + width + font : "desktop";
      await shootPicture(page, join(shots, name + ".png"), shots, { font });
      await proof.capture(page, name);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await checkRows(page);
      assert.match(await action(page).getAttribute("aria-label") ?? "", width ? /Hold to send after/ : /Ctrl\+Enter/);
      proof.record("view", { name, changes: await dividers(page).allTextContents(), steers: await steering(page).count(),
        action: await action(page).getAttribute("aria-label") });
      if (width) await page.context().close();
    }
    await desktop.reload();
    await bubble(desktop, "bot", partial).waitFor();
    await checkRows(desktop);
    await interrupt(desktop);
    await bubble(desktop, "bot", partial).getByText("Stopped", { exact: true }).waitFor();
    await checkRows(desktop);
    for (const text of [next, "Check the heading."]) {
      await submit(desktop, text);
      await settled(desktop, "reply " + text);
    }
    const phone = await openPage(pictureContext(360), proof.observe);
    await settled(phone, "reply Check the heading.");
    await proof.capture(phone, "tail after Stop");
    assert.equal(await bubble(phone, "user", friday).count(), 0);
    assert.equal(await dividers(phone).count(), 0);
    const cdp = await phone.context().newCDPSession(phone);
    const touch = (type: "touchStart" | "touchMove" | "touchEnd", y?: number) =>
      cdp.send("Input.dispatchTouchEvent", { type, touchPoints: y ? [{ x: 180, y }] : [] });
    await touch("touchStart", 220);
    for (let y = 250; y <= 520; y += 30) await touch("touchMove", y);
    await touch("touchEnd");
    await cdp.detach();
    await bubble(phone, "user", friday).waitFor();
    await checkRows(phone);
    await proof.capture(phone, "history after Stop");
    assert.equal(proof.receipts.length, 7);
  });
});

test("manual restart receipt on a busy tap does not mark the replacement as steered", async () => {
  const fixture = eventFixture();
  await withChat(fixture.open, async openPage => {
    const phone = await openPage(pictureContext(360), () => {});
    await submit(phone, "Review the draft.", "tap");
    fixture.event(0, "delta", "Writing");
    await bubble(phone, "bot", "Writing").waitFor();
    fixture.send = async () => ({ runId: "fixture-1", delivery: "restarted" });
    await submit(phone, "Check the title.", "tap");
    assert.equal(fixture.calls[1].mode, "steer");
    fixture.event(1, "done", "Done", { runId: "fixture-1" });
    await settled(phone, "Done");
    await phone.reload();
    await settled(phone, "Done");
    assert.equal(await steering(phone).count(), 0);
    assert.equal(await dividers(phone).count(), 0);
  });
});

test("effort display fixture in a narrow ChatView with no provider sends", async () => {
  const fixture = eventFixture();
  await withChat(fixture.open, async openPage => {
    const phone = await openPage(pictureContext(360), () => {});
    const snapshot = await phone.evaluate(async () => (await fetch("/api/bots?messages=200")).json());
    const bot = snapshot.bots[0];
    bot.name = "Effort fixture (synthetic)";
    const address = ["fixture-project", "example.invalid"].join("@");
    bot.messages = [
      ["gpt-5.4", "medium", "Check the schedule."],
      ["gpt-5.4", "high", "날짜를 다시 확인해 주세요."],
      ["gpt-5.5", "medium", "Review the account label for " + address],
    ].map(([model, effort, text], i) => ({
      id: String(i), parentId: i ? String(i - 1) : null, role: "user", kind: "text", at: Date.now(), text,
      trialSelection: { instanceId: "codex", model, effort },
    }));
    bot.activeLeafId = bot.messages.at(-1).id;
    bot.modelSelection = bot.messages.at(-1).trialSelection;
    await phone.route("**/api/bots?messages=200", route => route.fulfill({ json: snapshot }));
    await phone.reload();
    await bubble(phone, "user", address).waitFor();
    const shot = await shootPicture(phone, join(shots, "effort-fixture.png"), shots, { font: "Verdana" });
    assert.equal(shot.font, "Verdana");
    assert.deepEqual(await dividers(phone).allTextContents(), ["Medium → High", "gpt-5.4 High → gpt-5.5 Medium"]);
    assert.ok(await dividers(phone).evaluateAll(nodes => nodes.every(n => n.scrollWidth <= n.clientWidth)));
    assert.ok(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.equal(fixture.calls.length, 0);
  });
});
