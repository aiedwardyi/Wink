import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import type { Page } from "playwright";
import { pictureContext, shootPicture } from "../../../.claude/skills/verify-wink/picture-shots.mjs";
import { withChat } from "./browser.ts";
import { eventFixture } from "./fixture.ts";

const composer = "textarea[data-orbit-composer]";
const stop = "[data-orbit-composer-stop]";
const bubble = (page: Page, role: "user" | "bot", text: string) =>
  page.locator('[data-orbit-message="' + role + '"]').filter({ hasText: text });

async function submit(page: Page, text: string, key = "Enter") {
  const input = page.locator(composer);
  await input.fill(text);
  const sent = page.waitForResponse((res) => res.url().endsWith("/messages") && res.request().method() === "POST");
  if (key === "tap") await page.getByRole("button", { name: "Send message", exact: true }).tap();
  else await input.press(key);
  const response = await sent;
  assert.equal(response.status(), 200, response.url());
  return response.request().postDataJSON().sendId;
}

test("Wink composer and response path with manual events only", { timeout: 120000 }, async () => {
  const fixture = eventFixture();
  const shots = await mkdtemp(".omb-scratch/chat-shots-");
  const failures: string[] = [];
  await withChat(fixture.open, async (openPage) => {
    const observe = (page: Page) => {
      page.on("pageerror", (error) => failures.push(error.message));
      page.on("response", (res) => {
        const path = new URL(res.url()).pathname;
        if (path === "/api/bots/trial-bot/prewarm" && res.status() === 501) return;
        if (res.status() >= 400) failures.push(res.status() + " " + path);
      });
    };
    const desktop = await openPage(pictureContext(), observe);
    const busy = desktop.locator(stop);
    const question = "What should I check when switching models?";
    const first = await submit(desktop, question);
    assert.equal(first, fixture.calls[0].messageId);
    await busy.waitFor();
    fixture.event(0, "delta", "First draft");
    await bubble(desktop, "bot", "First draft").waitFor();
    await desktop.reload();
    await bubble(desktop, "bot", "First draft").waitFor();
    assert.equal(fixture.calls.length, 1);

    await desktop.locator("[data-model-label]").click();
    await desktop.getByRole("button", { name: /Use a local model/ }).click();
    await desktop.locator('[data-custom-option="gpt-5.5"]').click();
    const picked = desktop.waitForResponse((res) => res.request().method() === "PATCH" && res.request().postDataJSON()?.modelSelection);
    await desktop.locator('[data-model-cell="gpt-5.5"]').click();
    assert.equal((await picked).status(), 200);

    fixture.send = async () => ({ runId: "fixture-1", delivery: "restarted" });
    const second = await submit(desktop, "Keep it short and include a Korean example.");
    assert.equal(fixture.calls[1].messageId, second);
    assert.equal(fixture.calls[1].mode, "steer");
    assert.equal(fixture.calls[1].model, "gpt-5.5");
    fixture.event(0, "interrupted");
    fixture.event(0, "done", "Stale answer");
    const restart = { runId: "fixture-1" };
    fixture.event(1, "waiting", "", restart);
    fixture.event(1, "delta", "Keep the same", restart);
    fixture.event(1, "delta", " chat open.", restart);
    await bubble(desktop, "bot", "Keep the same chat open.").waitFor();
    await busy.waitFor();
    // Restart ends the old attempt. Its partial reply must remain separate and marked stopped.
    const previous = bubble(desktop, "bot", "First draft");
    await previous.getByText("Stopped", { exact: true }).waitFor();
    assert.equal(await previous.count(), 1);
    assert.equal(await previous.getByText("Keep the same chat open.").count(), 0);
    const final = "Keep the same chat open. Check that the new reply appears once.\n\nExample: 대화를 이어서 보여 주세요.";
    fixture.event(1, "done", final, restart);
    await bubble(desktop, "bot", "대화를 이어서").waitFor();
    await busy.waitFor({ state: "hidden" });
    assert.equal(await bubble(desktop, "bot", "Keep the same").count(), 1);
    assert.equal(await bubble(desktop, "bot", "Stale answer").count(), 0);
    assert.equal(await bubble(desktop, "user", question).count(), 1);
    console.log("PASS visible deltas, reload, picker, same-run restart and stale interruption");

    fixture.send = async () => ({ runId: "fixture-3", delivery: "started" });
    await submit(desktop, "Check a queued follow-up too.");
    await busy.waitFor();
    fixture.send = async () => ({ runId: "fixture-4", delivery: "queued" });
    const next = "What happens if I reload?";
    await submit(desktop, next, "Control+Enter");
    assert.equal(fixture.calls[3].mode, "queue");
    await desktop.reload();
    await bubble(desktop, "user", next).waitFor();
    fixture.event(2, "done", "Send one line while the previous reply is still running.");
    fixture.event(3, "delta", "After reload");
    await bubble(desktop, "bot", "After reload").waitFor();
    fixture.event(3, "done", "After reload, the conversation should still show each message once.");
    await busy.waitFor({ state: "hidden" });
    await bubble(desktop, "bot", "the conversation should").waitFor();
    assert.equal(await bubble(desktop, "user", next).count(), 1);
    assert.equal(fixture.calls.length, 4);
    console.log("PASS queued follow-up survives reload without resubmission");
    await shootPicture(desktop, join(shots, "fixture-desktop.png"), shots);

    fixture.send = async () => ({ runId: "fixture-" + fixture.calls.length, delivery: "started" });
    await submit(desktop, "Stop this request.");
    await busy.waitFor();
    fixture.event(4, "delta", "Pending");
    await bubble(desktop, "bot", "Pending").waitFor();
    const stopped = desktop.waitForResponse((res) => res.url().endsWith("/interrupt"));
    await busy.click();
    assert.equal((await stopped).status(), 200);
    assert.deepEqual(fixture.stops, [{ threadId: fixture.calls[4].threadId, runId: "fixture-5",
      messageId: fixture.calls[4].messageId, cancelOnly: false, pending: [] }]);
    fixture.event(4, "done", "Late answer");
    await desktop.reload();
    await desktop.locator(composer).waitFor();
    await busy.waitFor({ state: "hidden" });
    assert.equal(await bubble(desktop, "bot", "Late answer").count(), 0);
    const retryText = "Try this request again.";
    await submit(desktop, retryText);
    fixture.event(5, "error", "Fixture failure");
    const retried = desktop.waitForResponse((res) => res.url().endsWith("/edit"));
    await desktop.getByRole("button", { name: "Retry", exact: true }).click();
    assert.equal((await retried).status(), 200);
    assert.equal(fixture.calls[6].text, retryText);
    assert.notEqual(fixture.calls[5].messageId, fixture.calls[6].messageId);
    fixture.event(6, "done", "Recovered answer");
    await bubble(desktop, "bot", "Recovered answer").waitFor();
    await desktop.reload();
    await bubble(desktop, "bot", "Recovered answer").waitFor();
    assert.equal(await bubble(desktop, "user", retryText).count(), 1);
    assert.equal(fixture.calls.length, 7);
    console.log("PASS Stop, late completion, error row, Retry and final reload");
    await desktop.context().close();

    for (const [width, font] of [[360, ""], [392, ""], [392, "Verdana"]] as const) {
      const page = await openPage(pictureContext(width), observe);
      await bubble(page, "bot", "Recovered answer").waitFor();
      if (width === 360) {
        await submit(page, "휴대폰에서도 같은 대화가 보이나요?", "tap");
        fixture.event(7, "done", "네. 이전 메시지와 마지막 답변이 모두 보여요.");
      }
      await bubble(page, "bot", "마지막 답변").waitFor();
      await shootPicture(page, join(shots, "fixture-phone-" + width + font + ".png"), shots, { font });
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      assert.ok(await page.evaluate(() => [...document.images].every((img) => img.naturalWidth > 0)));
      await page.context().close();
    }
    assert.equal(fixture.calls.length, 8);
    const live = await openPage(pictureContext(), observe);
    await submit(live, "List the checks.");
    fixture.event(8, "delta", "Check");
    await bubble(live, "bot", "Check").last().waitFor();
    fixture.send = async () => ({ runId: "fixture-9", delivery: "steered" });
    await submit(live, "Include Stop.");
    fixture.event(9, "delta", " Stop too.", { runId: "fixture-9" });
    await bubble(live, "bot", "Check Stop too.").waitFor();
    assert.equal(await live.getByRole("log").getByText("Steer", { exact: true }).count(), 0);
    fixture.event(8, "done", "Check Stop too.");
    await live.locator(stop).waitFor({ state: "hidden" });
    assert.equal(await bubble(live, "bot", "Check Stop too.").count(), 1);

    let release!: () => void;
    const receipt = new Promise<void>((resolve) => { release = resolve; });
    fixture.send = async () => {
      await receipt;
      return { runId: "fixture-11", delivery: "started" };
    };
    const interrupt = live.waitForRequest((req) => req.url().endsWith("/interrupt"));
    const posting = submit(live, "Stop before the receipt arrives.");
    try {
      await live.locator(stop).click();
      await interrupt;
    } finally {
      release();
    }
    assert.equal((await (await interrupt).response())?.status(), 200);
    await posting;
    assert.equal(fixture.stops.at(-1)?.runId, "fixture-11");
    assert.equal(fixture.calls.length, 11);
    console.log("PASS native steering keeps the stream and early Stop targets the pending send");
    assert.deepEqual(failures, []);
  });
  assert.ok(fixture.closed);
  console.log("PASS desktop, touch send and phone widths. Manual fixture shots in " + shots);
});
