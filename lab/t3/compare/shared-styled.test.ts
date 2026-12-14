import assert from "node:assert/strict";
import test from "node:test";
import type { Page } from "playwright";
import { controls, earlier, latest } from "../inner/controls.ts";
import { mountInner } from "../inner/mount.ts";
import { bubble, composer, interrupt, settled, stop, submit } from "./proof.ts";
import { evidence } from "./shared-evidence.ts";
import { withShared } from "./shared.ts";

async function styled(page: Page) {
  const composer = page.locator("#root[data-wink-inner] [data-chat-composer-main-surface]");
  await composer.waitFor();
  assert.equal(await composer.evaluate(node => getComputedStyle(node).borderRadius), "22px");
  assert.equal(await page.locator("[data-chat-header]:visible, [data-slot=sidebar]:visible").count(), 0);
  assert.equal((await page.context().cookies()).length, 0);
  assert.ok(await page.evaluate(() => window === top && !document.cookie && !location.search && !location.hash));
}

test("Wink and styled native T3 keep independent conversations on one host", { timeout: 150000 }, async () => {
  const { trace, picture, observe, afterClose, audit, verify } = evidence();
  const lines = ["Start a fresh check.", "Check the introduction.", "Verify the first example.",
    "Review the middle section.", "Check the last example.", "Prepare the final summary."];
  const mobile = "마지막 문장을 확인해 주세요.";
  let nativeThread = "";
  let foreignPreview = false;
  let ownPreview = false;
  const inspected: string[] = [];
  await withShared({
    audit, afterClose,
    inspect(frame) {
      inspected.push(frame);
      foreignPreview ||= ["Open the review.", "Stop this draft.", "Finish the review."].some(text => frame.includes(text));
      ownPreview ||= frame.includes("Open the outline.");
    },
    async mountInner(input) {
      const { page, host, threadId } = input;
      observe(page);
      nativeThread ||= threadId;
      assert.equal(threadId, nativeThread);
      assert.ok(Object.isFrozen(host));
      assert.deepEqual(Object.keys(host).sort(), ["environmentId", "origin", "url"]);
      await assert.rejects(mountInner({ ...input, threadId: "other" }), /assigned shared thread/);
      await assert.rejects(mountInner({ ...input, host: { origin: host.origin, cwd: "", browserToken: "" } }), /assigned/);
      for (const url of [host.url + "?extra=1", host.url + "#other", host.origin + "/other"]) {
        await assert.rejects(mountInner({ ...input, host: { ...host, url } }), /assigned/);
      }
      assert.equal(page.url(), "about:blank");
      const panel = await mountInner(input);
      await assert.rejects(panel.showThread("other"), /assigned/);
      await panel.showThread(threadId);
      assert.equal(page.url(), host.url);
      assert.equal(page.frames().length, 1);
      await styled(page);
      await page.getByRole("button", { name: "Dismiss", exact: true }).click();
      trace("mount", { assigned: true, wrongThreadRefused: true, wrongUrlsRefused: true, cookies: 0 });
      return panel;
    },
    async drive({ wink, page, host, threadId, inner, openInner }) {
      observe(wink);
      const denied = await page.evaluate(async origin => {
        const blocked = (path: string) => fetch(origin + path).then(() => false, () => true);
        return Promise.all([blocked("/other/thread"), blocked("/api/auth/session?extra=1")]);
      }, host.origin);
      assert.deepEqual(denied, [true, true]);
      trace("access", { wrongThreadBlocked: denied[0], alteredSessionUrlBlocked: denied[1] });
      const { send, button, changeModel, queue } = controls(page);
      const stopB = button("Stop generation");
      const partial = "The draft is still in progress.";
      const checkA = async () => {
        assert.ok(await wink.locator(stop).isVisible());
        assert.ok(await bubble(wink, "bot", partial).isVisible());
        assert.equal(await wink.locator("[data-model-label]").innerText(), "gpt-5.4");
      };
      await Promise.all([submit(wink, "Open the review."), send("Open the outline.")]);
      await Promise.all([settled(wink, "reply Open the review."), latest(page, "reply Open the outline.")]);
      await button("Submit message").waitFor();
      await Promise.all([submit(wink, "Stop this draft."), send("Draft the report for Friday.")]);
      await Promise.all([bubble(wink, "bot", partial).waitFor(), latest(page, "Checking the schedule.")]);
      await stopB.waitFor();
      await checkA();
      await picture(wink, "wink-active");
      await picture(page, "native-active");
      console.log("Both streams active");
      await send("Use Monday instead.");
      await latest(page, "The report is due Monday.");
      await stopB.waitFor({ state: "hidden" });
      await changeModel();
      await send("Check the revised outline.");
      await latest(page, "reply Check the revised outline.");
      await page.getByText(/gpt-5\.4 → gpt-5\.5/).first().waitFor();
      await picture(page, "divider");
      await checkA();
      console.log("Native steer and model divider, Wink still busy");

      await send("Pause for review.");
      await latest(page, "Review underway.");
      await stopB.waitFor();
      const follow = "Check the closing paragraph.";
      await queue(follow);
      await picture(page, "queue");
      await stopB.click();
      await stopB.waitFor({ state: "hidden" });
      await page.getByText(/Run interrupted/).last().waitFor();
      await page.getByText("Review underway.", { exact: true }).waitFor();
      await checkA();
      await button(/Send now/).waitFor();
      await picture(page, "native-stopped");
      await button(/Send now/).click();
      await latest(page, "reply " + follow);
      await checkA();
      console.log("Native queue, targeted Stop and Send now, Wink unchanged");

      await send("hold");
      await latest(page, "reply");
      await stopB.waitFor();
      const unread = "Finish the review.";
      const queuedId = await submit(wink, unread, "Control+Enter");
      await bubble(wink, "user", unread).waitFor();
      const stopped = await interrupt(wink);
      assert.deepEqual(stopped.returned.map((row: { sendId: string }) => row.sendId), [queuedId]);
      await wink.getByText("Stopped", { exact: true }).waitFor();
      await wink.reload();
      await wink.locator(composer).waitFor();
      assert.equal(await wink.locator(composer).inputValue(), unread);
      await picture(wink, "wink-draft");
      assert.ok(await stopB.isVisible());
      await wink.locator(composer).press("Enter");
      await settled(wink, "reply Finish the review.");
      assert.ok(await stopB.isVisible());
      trace("A stopped and sent again", { nativeStillBusy: true });
      await latest(page, "reply");
      await send("Finish the outline.");
      await latest(page, "reply Finish the outline.");
      await stopB.waitFor({ state: "hidden" });
      await Promise.all([wink.reload(), page.reload()]);
      await inner.showThread(threadId);
      await styled(page);
      await button("gpt-5.5, Medium").waitFor();
      await latest(page, "reply Finish the outline.");
      await settled(wink, "reply Finish the review.");
      assert.equal(await bubble(wink, "bot", "Finish the outline.").count(), 0);
      assert.equal(await page.getByText("reply Finish the review.", { exact: true }).count(), 0);
      assert.equal(await wink.getByText("Stopped", { exact: true }).count(), 1);
      await picture(wink, "wink-reload");
      console.log("Wink targeted Stop and resend, native steer and both reloads");

      await send("failure");
      await page.getByText(/Scripted failure/).first().waitFor();
      assert.equal(await button(/Retry/).count(), 0);
      await picture(page, "failure");
      await button("Dismiss error").click();
      for (const line of lines) {
        await send(line);
        await latest(page, "reply " + line);
        await button("Submit message").waitFor();
      }
      console.log("No native Retry on scripted failure. Separate new sends succeeded.");
      const last = "reply " + lines.at(-1);
      await picture(page, "native-desktop");
      for (const width of [360, 392]) {
        const { page: phone, inner: panel } = await openInner(width);
        await latest(phone, last);
        if (width === 392) {
          await phone.getByTestId("composer-editor").tap();
          await phone.keyboard.insertText(mobile);
          await phone.getByRole("button", { name: "Submit message" }).tap();
          await Promise.all([latest(phone, "reply " + mobile), latest(page, "reply " + mobile)]);
          await picture(phone, "native-392");
          await picture(phone, "native-392-Verdana", "Verdana");
          await latest(phone, "reply " + mobile);
        } else {
          await picture(phone, "native-360");
        }
        await panel.dispose();
      }
      console.log("Native touch send, desktop sync, 360/392 and Verdana");
      await page.reload();
      await inner.showThread(threadId);
      await styled(page);
      await latest(page, "reply " + mobile);
      await earlier(page, "reply Open the outline.");
      assert.equal(page.url(), host.url);
      await picture(page, "earlier");
      console.log("Earliest reply visible after native reload and scroll");
    },
  });
  const otherThread = verify(nativeThread, lines, mobile);
  const foreignId = inspected.some(frame => frame.includes(otherThread));
  trace("shell visibility", { ownPreview, foreignPreview, foreignId });
  assert.ok(inspected.some(frame => frame.includes(nativeThread)));
  assert.equal(foreignId, false, "native socket received another thread ID");
  assert.ok(ownPreview, "native responses must be inspected");
  assert.equal(foreignPreview, false, "native socket received the other chat's preview");
});
