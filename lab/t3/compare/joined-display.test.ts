import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, mkdtempSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import type { Page } from "playwright";
import { controls, latest } from "../inner/controls.ts";
import { mountInner } from "../inner/mount.ts";
import { checkLayout, checkStyles, choose, closeQuick, openQuick, selected } from "./picker-proof.ts";
import { bubble, interrupt, stop, submit } from "./proof.ts";
import { permits, withShared } from "./shared.ts";

test("native model writes are limited to the assigned thread and supported options", () => {
  const modelSelection = { instanceId: "codex", model: "gpt-5.5", options: [{ id: "reasoningEffort", value: "medium" }] };
  const allowed = (extra: object) => permits(JSON.stringify({
    _tag: "Request", tag: "orchestration.dispatchCommand",
    payload: { type: "thread.model-selection.set", commandId: "pick", threadId: "native", modelSelection, ...extra },
  }), "native", () => {});
  assert.equal(allowed({}), true);
  assert.equal(allowed({ threadId: "other" }), false);
  assert.equal(allowed({ runtimeMode: "approval-required" }), false);
  assert.equal(allowed({ modelSelection: { ...modelSelection, instanceId: "other" } }), false);
  assert.equal(allowed({ modelSelection: { ...modelSelection, options: [{ id: "reasoningEffort", value: "max" }] } }), false);
});

test("both trial chats keep their picker, sidebar and interrupted text on the same T3 host", { timeout: 140000 }, async () => {
  const dir = mkdtempSync(resolve(".omb-scratch/T3-PICKER-1214.ui-"));
  console.log(dir);
  const errors: string[] = [];
  const commands: string[] = [];
  const changes = new Map<number, { threadId: string; modelSelection: object }>();
  const starts: { inputHash: string; threadId: string; model: string; requestedEffort?: string }[] = [];
  const mobile = "일정 확인 부탁드립니다. Please review the timeline.";
  const review = "Pause for review.";
  const trace = (entry: object) => appendFileSync(join(dir, "picker.jsonl"), JSON.stringify(entry) + "\n");
  async function picture(page: Page, name: string) {
    await page.evaluate(() => document.fonts.ready.then(() => {}));
    await page.screenshot({ path: join(dir, name + ".png"), animations: "disabled" });
  }
  async function show(page: Page, name: string, action: "Submit message" | "Stop generation" | "idle") {
    await openQuick(page);
    await picture(page, name + "-quick");
    trace({ name, action, ...await checkLayout(page, action) });
  }
  await withShared({
    chatOptions: { sidebar: true }, mountInner,
    audit(name) {
      if (name === "thread.model-selection.set" || name === "provider.switch") commands.push(name);
    },
    inspect(frame) {
      for (const item of JSON.parse(frame).values ?? []) {
        const event = item.event;
        if (event?.type === "thread.model-selection-updated") {
          changes.set(item.sequence, { threadId: event.threadId, modelSelection: event.payload.modelSelection });
        }
      }
    },
    afterClose(root) {
      for (const line of readFileSync(join(root, "fixture.ndjson"), "utf8").trim().split("\n")) {
        const row = JSON.parse(line);
        if (row.method === "turn/start") starts.push(row);
      }
    },
    async drive({ page, wink, openInner, threadId }) {
      for (const view of [page, wink]) {
        view.on("pageerror", error => errors.push(error.message));
      }
      await page.getByRole("button", { name: "Dismiss", exact: true }).click();
      assert.equal(await page.locator('[data-wink-shell="native"]').count(), 1);
      assert.equal(await wink.locator('[data-wink-shell="wink"]').count(), 1);
      const narrow = (await openInner(360)).page;
      narrow.on("pageerror", error => errors.push(error.message));
      await narrow.getByRole("button", { name: "Dismiss", exact: true }).click();
      const header = wink.locator('button:has([data-model-label])');
      assert.equal(await header.count(), 1);
      assert.ok(await header.evaluate(button => button.getBoundingClientRect().bottom < innerHeight / 2));
      for (const [view, name] of [[page, "desktop"], [narrow, "phone-360"]] as const) {
        await selected(view, "gpt-5.4");
        await picture(view, name + "-closed");
        await show(view, name, "idle");
        if (view === page) await checkStyles(view);
        await closeQuick(view);
      }
      for (const shortcut of ["Control+Shift+m", "Control+Shift+e", "Alt+m"]) {
        await page.keyboard.press(shortcut);
        await page.locator("[data-quick-model-picker][role=dialog]").waitFor();
        assert.equal(await page.locator("[data-model-picker-content]").count(), 1);
        await closeQuick(page);
      }
      await narrow.setViewportSize({ width: 360, height: 420 });
      await narrow.addStyleTag({ content: '* { font-family: Verdana !important; }' });
      const editor = narrow.getByTestId("composer-editor");
      await controls(narrow).button("Expand composer").tap();
      await editor.tap();
      await narrow.keyboard.insertText(mobile);
      await openQuick(page);
      await show(narrow, "compact-draft", "Submit message");
      await choose(narrow, "gpt-5.5", true);
      await selected(page, "gpt-5.5");
      assert.equal(await page.locator('[data-quick-model="gpt-5.5"]').getAttribute("aria-checked"), "true");
      await closeQuick(page);
      assert.equal(await editor.innerText(), mobile);
      await controls(narrow).button("Submit message").tap();
      await narrow.locator("[data-quick-model-picker][role=dialog]").waitFor({ state: "hidden" });
      await latest(page, "reply " + mobile);
      await narrow.setViewportSize({ width: 360, height: 844 });
      await openQuick(page);
      await choose(page, "gpt-5.4");
      await selected(narrow, "gpt-5.4");
      const { send, button, queue } = controls(page);
      const partial = "The draft is still in progress.";
      await Promise.all([submit(wink, "Stop this draft."), send("Draft the report for Friday.")]);
      await Promise.all([bubble(wink, "bot", partial).waitFor(), latest(page, "Checking the schedule.")]);
      await send("Use Monday instead.");
      await latest(page, "The report is due Monday.");
      await button("Stop generation").waitFor({ state: "hidden" });
      await page.getByTestId("composer-editor").click();
      await page.keyboard.insertText(review);
      await show(page, "desktop-draft", "Submit message");
      await choose(page, "gpt-5.5");
      await selected(narrow, "gpt-5.5");
      assert.equal(await page.getByTestId("composer-editor").innerText(), review);
      await button("Submit message").click();
      await latest(page, "Review underway.");
      await show(narrow, "phone-stop", "Stop generation");
      await closeQuick(narrow);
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
      await show(page, "desktop-stop", "Stop generation");
      await page.getByLabel(/Queued message 1 of 1/).waitFor();
      assert.equal(await wink.locator("[data-model-label]").innerText(), "gpt-5.4");
      assert.equal(await page.getByText(partial, { exact: true }).count(), 0);
      await button("Stop generation").click();
      await page.locator("[data-quick-model-picker][role=dialog]").waitFor({ state: "hidden" });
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
      await selected(page, "gpt-5.5");
      await button(/Send now/).waitFor();
      await picture(page, "reopened");
      const phone = (await openInner(392)).page;
      phone.on("pageerror", error => errors.push(error.message));
      await phone.getByRole("button", { name: "Dismiss", exact: true }).click();
      await phone.getByText("Review underway.", { exact: true }).waitFor();
      await phone.locator('[data-wink-shell="native"]').waitFor();
      await selected(phone, "gpt-5.5");
      await picture(phone, "phone-392-closed");
      await show(phone, "phone-392", "idle");
      await closeQuick(phone);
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
      const saved = [...changes.values()];
      trace({ commands, saved: saved.map(item => item.modelSelection) });
      assert.deepEqual(commands, Array(3).fill("thread.model-selection.set"));
      assert.deepEqual(saved, ["gpt-5.5", "gpt-5.4", "gpt-5.5"].map(model => ({
        threadId, modelSelection: { instanceId: "codex", model, options: [{ id: "reasoningEffort", value: "medium" }] },
      })));
      assert.deepEqual(errors, []);
    },
  });
  const threadFor = (text: string) => starts.find(row =>
    row.inputHash === createHash("sha256").update(text).digest("hex"))?.threadId;
  const native = threadFor(mobile);
  assert.ok(native && threadFor("Stop this draft."));
  assert.notEqual(native, threadFor("Stop this draft."));
  const turns = starts.map(row => ({ native: row.threadId === native, model: row.model, requestedEffort: row.requestedEffort }));
  trace({ turns });
  assert.deepEqual(turns.filter(row => row.native).map(row => row.model), ["gpt-5.5", "gpt-5.4", "gpt-5.5"]);
  assert.deepEqual(turns.filter(row => !row.native).map(row => row.model), ["gpt-5.4"]);
  assert.ok(turns.every(row => row.requestedEffort === "medium"));
});
