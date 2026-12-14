import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import type { Page } from "playwright";
import { pictureContext, shootPicture } from "../../../.claude/skills/verify-wink/picture-shots.mjs";
import { bubble, composer, evidence, interrupt, settled, stop, submit, switchModel } from "./proof.ts";

const shots = mkdtempSync(".omb-scratch/T3-COMPARE-1214-ui-");
console.log("Real T3, scripted providers", shots);
const screenshot = (page: Page, name: string, font = "") => shootPicture(page, join(shots, name + ".png"), shots, { font });

test("real ACP replacement behind a same-run steer, including live reload", { timeout: 90000 }, async () => {
  const proof = evidence(shots, "acp");
  await proof.run(async openPage => {
    const desktop = await openPage(pictureContext(), proof.observe);
    const first = await submit(desktop, "trial-park");
    await bubble(desktop, "bot", "pending").waitFor();
    await proof.capture(desktop, "original");
    const next = await submit(desktop, "trial-continue visibly");
    await bubble(desktop, "bot", "ACP reply").waitFor();
    await proof.capture(desktop, "replacement");
    await bubble(desktop, "bot", "pending").getByText("Stopped", { exact: true }).waitFor();
    assert.equal(await bubble(desktop, "bot", "pending").count(), 1);
    await desktop.locator(stop).waitFor();
    await desktop.reload();
    await bubble(desktop, "bot", "ACP reply").waitFor();
    await desktop.locator(stop).waitFor();
    await proof.capture(desktop, "replacement reloaded");
    await bubble(desktop, "bot", "pending").getByText("Stopped", { exact: true }).waitFor();
    assert.equal(await bubble(desktop, "bot", "pending").count(), 1);
    assert.equal(await desktop.getByRole("log").getByText("Steer", { exact: true }).count(), 0,
      "a restarted provider attempt must not show an in-place Steer marker");
    await screenshot(desktop, "acp-replacement-desktop");
    await settled(desktop, "ACP reply");
    await desktop.reload();
    await settled(desktop, "ACP reply");
    await proof.capture(desktop, "final reloaded");
    const [a, b] = proof.receipts;
    assert.equal(a.runId, b.runId);
    assert.ok(["steered", "restarted"].includes(b.delivery));
    const original = proof.events.find(e => e.messageId === first && e.type === "delta")!;
    const replacement = proof.events.find(e => e.messageId === next && e.type === "delta")!;
    assert.notEqual(original.attemptId, replacement.attemptId);
    assert.deepEqual([original.attemptOrdinal, replacement.attemptOrdinal], [1, 2]);
    assert.deepEqual(proof.events.filter(e => e.type === "done").map(e => e.messageId), [next]);
    assert.deepEqual(proof.streams.map(s => s.partial), ["pending", "ACP reply"]);
    assert.equal(proof.provider().filter(p => p.method === "session/prompt").length, 2);
    console.log("ACP delivery", b.delivery, "one run, attempts 1 and 2, two prompts, one answer");
  });
});

test("real Codex delivery through Wink across desktop and offline phone", { timeout: 150000 }, async () => {
  const proof = evidence(shots, "codex");
  const { observe, capture, receipts, events, provider } = proof;
  const starts = () => provider().filter(p => p.method === "turn/start");
  await proof.run(async (openPage, disconnect) => {
    const desktop = await openPage(pictureContext(), observe);
    const phone = await openPage(pictureContext(392), observe);
    const opening = "Start the report.";
    const friday = "Draft the report for Friday.";
    const monday = "Use Monday instead.";
    const quick = "Which deadline?";
    await submit(desktop, opening);
    await settled(phone, "reply " + opening);
    const first = await submit(desktop, friday);
    await bubble(phone, "bot", "Checking the schedule.").waitFor();
    await capture(phone, "before steering");
    const steer = await submit(phone, monday, "tap");
    await submit(desktop, quick, "Control+Enter");
    assert.equal(receipts.at(-1)?.delivery, "queued");
    await capture(desktop, "steered and queued");
    await bubble(desktop, "bot", "The report is due Monday.").waitFor();
    await capture(desktop, "in-place delta");
    await settled(desktop, "reply " + quick);
    const delta = (id: string) => events.find(e => e.messageId === id && e.type === "delta")!;
    assert.equal(receipts[1].runId, receipts[2].runId);
    assert.equal(receipts[2].delivery, "steered");
    assert.ok(delta(first).attemptId);
    assert.equal(delta(first).attemptId, delta(steer).attemptId);
    assert.equal(proof.streams.findLast(s => s.id === steer)?.partial, "Checking the schedule. The report is due Monday.");
    assert.deepEqual(provider().map(p => p.input), [opening, friday, monday, quick]);
    assert.equal(provider()[2].method, "turn/steer");
    await desktop.reload();
    await settled(desktop, "reply " + quick);
    await capture(desktop, "in-place and queue reloaded");
    assert.equal(await desktop.getByRole("log").getByText("Steer", { exact: true }).count(), 1);
    assert.equal(events.filter(event => event.type === "steer-confirmed" && event.messageId === steer).length, 1);
    await screenshot(desktop, "monday-desktop");
    console.log("In-place steer, same run and attempt, ordinary queue drained");

    const draft = "Stop this draft.";
    const queued = "Still waiting for review.";
    const partial = "The draft is still in progress.";
    const stale = await submit(desktop, draft);
    await bubble(phone, "bot", partial).waitFor();
    await submit(desktop, queued, "Control+Enter");
    await bubble(desktop, "user", queued).waitFor();
    await switchModel(desktop);
    await desktop.reload();
    await bubble(desktop, "user", queued).waitFor();
    await capture(desktop, "unread queue and pending model reloaded");
    await capture(phone, "before going offline");
    assert.equal(starts().some(s => s.input === queued), false);
    assert.equal(starts().at(-1)?.input, draft);
    await disconnect(phone);
    assert.equal(await phone.evaluate(() => navigator.onLine), false);
    assert.equal(await phone.evaluate(() => fetch("/api/instances").then(() => true, () => false)), false);
    const stopped = await interrupt(desktop);
    assert.equal(stopped.stopped, true);
    assert.equal(stopped.returned?.length ?? 0, 1, "Stop must return the unread queue entry");
    assert.equal(stopped.returned[0].text, queued);
    assert.equal(stopped.returned[0].sendId, receipts.at(-1)?.messageId);
    await desktop.waitForFunction(({ selector, text }) =>
      (document.querySelector(selector) as HTMLTextAreaElement)?.value === text, { selector: composer, text: queued });
    await desktop.getByText("Stopped", { exact: true }).waitFor();
    const value = await desktop.locator(composer).inputValue();
    proof.record("Stop", { returned: stopped.returned?.length ?? 0, draft: value, provider: starts() });
    assert.equal(starts().some(s => s.input === queued), false);
    assert.equal(value, queued);
    await capture(desktop, "after actual Stop");
    await screenshot(desktop, "draft-returned");
    await desktop.reload();
    await desktop.locator(composer).waitFor();
    assert.equal(await desktop.locator(composer).inputValue(), queued);
    await desktop.locator(composer).press("Enter");
    await settled(desktop, "reply " + queued);
    assert.equal(starts().filter(s => s.input === queued).length, 1);
    assert.equal(starts().at(-1)?.model, "gpt-5.5");
    console.log("Unread follow-up restored once across reload. Only explicit send reached provider.");
    const racing = "Finish during Stop.";
    await submit(desktop, racing);
    await bubble(desktop, "bot", "The last line is pending.").waitFor();
    const status = await desktop.evaluate(async id => (await fetch(location.origin + "/api/bots/trial-bot/interrupt", {
      method: "POST", headers: { "Content-Type": "application/json", "x-trial-message": id }, body: "{}",
    })).status, stale);
    assert.equal(status, 409);
    await desktop.locator(stop).waitFor();
    await interrupt(desktop);
    await desktop.locator(stop).waitFor({ state: "hidden" });
    assert.ok(provider().some(p => p.method === "completed-on-interrupt"));

    const retry = "Retry this check.";
    await submit(desktop, retry);
    const [request] = await Promise.all([
      desktop.waitForRequest(req => req.url().endsWith("/edit")),
      desktop.getByRole("button", { name: "Retry", exact: true }).click(),
    ]);
    const duplicate = await desktop.evaluate(async ({ url, text }) => (await fetch(url, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: text,
    })).status, { url: request.url(), text: request.postData()! });
    const statuses = [(await request.response())?.status(), duplicate];
    assert.deepEqual(statuses, [200, 409]);
    await settled(desktop, "reply " + retry);
    assert.equal(starts().filter(s => s.input === retry).length, 2);
    assert.equal(await bubble(desktop, "user", retry).count(), 1);
    await capture(phone, "still offline");
    assert.equal(await bubble(phone, "bot", "reply " + retry).count(), 0);
    assert.equal(await phone.getByText("Stopped", { exact: true }).count(), 0);
    assert.equal(await bubble(phone, "bot", "reply " + queued).count(), 0);
    const connected = phone.waitForResponse(r => r.url().includes("/api/events") && r.status() === 200);
    await phone.context().setOffline(false);
    await connected;
    await settled(phone, "reply " + retry);
    assert.equal(await phone.getByText("Stopped", { exact: true }).count(), 2);
    await capture(phone, "reconnected without refresh");
    await screenshot(phone, "reconnect-phone");
    for (const page of [desktop, phone]) {
      await page.reload();
      await settled(page, "reply " + retry);
      await capture(page, "Stop and Retry reloaded");
      assert.equal(await page.getByText("Stopped", { exact: true }).count(), 2);
      assert.equal(await bubble(page, "bot", partial).count(), 1);
      assert.equal(await bubble(page, "user", queued).count(), 1);
      assert.equal(await bubble(page, "user", retry).count(), 1);
    }
    await screenshot(desktop, "stopped-desktop");
    console.log("Stale Stop 409, completion during interrupt, Retry 200/409, offline reconnect and reload");

    const follow = ["Check the summary.", "Review the headings.", "List open issues.", "Confirm the date.", "마지막 확인 부탁해요."];
    for (const [i, text] of follow.entries()) {
      const mobile = i % 2 === 0;
      await submit(mobile ? phone : desktop, text, mobile ? "tap" : "Enter");
      await settled(desktop, "reply " + text);
      await settled(phone, "reply " + text);
    }
    assert.deepEqual(starts().slice(-5).map(p => [p.input, p.model, p.requestedEffort]),
      follow.map(text => [text, "gpt-5.5", "medium"]));
    for (const page of [desktop, phone]) {
      await page.reload();
      await settled(page, "reply " + follow.at(-1));
      const earlier = page.getByRole("button", { name: "Show earlier messages" });
      if (await earlier.count()) await earlier.click();
      await bubble(page, "user", opening).waitFor({ state: "attached" });
      const rows = await capture(page, "five sends reloaded");
      const users = rows.filter(r => r.role === "user").map(r => r.text.replace(/\s*sent mid-turn$/, ""));
      assert.deepEqual(users, [opening, friday, monday, quick, draft, queued, racing, retry, ...follow]);
      assert.deepEqual(rows.filter(r => r.role === "bot").slice(-5).map(r => r.text), follow.map(text => "reply " + text));
    }
    await screenshot(desktop, "ordered-desktop");
    for (const [width, font] of [[360, ""], [392, ""], [392, "Verdana"]] as const) {
      const page = await openPage(pictureContext(width), observe);
      await settled(page, "reply " + follow.at(-1));
      await screenshot(page, "ordered-phone-" + width + font, font);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await page.context().close();
    }
    console.log("Five distinct sends on scripted gpt-5.5, medium, ordered once on both clients");
    const cancel = "Explicit resend only.";
    await phone.reload();
    await settled(phone, "reply " + follow.at(-1));
    await submit(desktop, "hold");
    await desktop.getByText("reply", { exact: true }).last().waitFor();
    await desktop.locator(stop).waitFor();
    await submit(desktop, cancel, "Control+Enter");
    const row = bubble(desktop, "user", cancel);
    await row.locator("[data-orbit-message-content]").click({ button: "right" });
    const [deleted] = await Promise.all([
      desktop.waitForResponse(r => r.request().method() === "DELETE" && r.url().includes("/queue/")),
      desktop.locator("[data-menu-cancel-queued]").click(),
    ]);
    assert.equal((await deleted.json()).cancelled, true);
    await row.waitFor({ state: "hidden" });
    const pickedUp = "Pause for review.";
    await submit(desktop, pickedUp, "Control+Enter");
    assert.equal(receipts.at(-1)?.delivery, "queued");
    assert.equal(starts().some(s => s.input === pickedUp), false);
    const recovered = await interrupt(desktop);
    assert.equal(recovered.returned?.length, 1);
    assert.equal(recovered.returned[0].text, pickedUp);
    await desktop.waitForFunction(({ selector, text }) =>
      (document.querySelector(selector) as HTMLTextAreaElement)?.value === text, { selector: composer, text: pickedUp });
    assert.equal(starts().some(s => s.input === pickedUp), false);
    await desktop.locator(composer).press("Enter");
    await bubble(phone, "bot", "Review underway.").waitFor();
    await capture(phone, "provider pickup on observing phone");
    await capture(desktop, "provider pickup on stopping desktop");
    await Promise.all([screenshot(phone, "pickup-phone"), screenshot(desktop, "pickup-desktop")]);
    console.log("Stop button on pickup", { phone: await phone.locator(stop).isVisible(),
      desktop: await desktop.locator(stop).isVisible() });
    assert.ok(await desktop.locator(stop).isVisible(), "Stop must remain visible on the next active run");
    await bubble(desktop, "bot", "Review underway.").waitFor();
    await capture(desktop, "second follow-up now at the provider");
    assert.equal(starts().at(-1)?.input, pickedUp);
    const alreadyStarted = await interrupt(desktop);
    assert.equal(alreadyStarted.returned?.length ?? 0, 0);
    await desktop.locator(stop).waitFor({ state: "hidden" });
    await bubble(desktop, "bot", "Review underway.").getByText("Stopped", { exact: true }).waitFor();
    await capture(desktop, "Stop after provider pickup");
    assert.equal(starts().some(s => s.input === cancel), false);
    assert.equal(await desktop.locator(composer).inputValue(), "");
    await submit(desktop, cancel);
    await settled(desktop, "reply " + cancel);
    await desktop.reload();
    await settled(desktop, "reply " + cancel);
    assert.equal(await row.count(), 1);
    assert.equal(starts().filter(s => s.input === cancel).length, 1);
    await capture(desktop, "manual resend after cancel");
    console.log("Queue Cancel before Stop prevented delivery. One manual resend reached the provider.");
    assert.deepEqual(starts().map(s => s.input), [
      opening, friday, quick, draft, queued, racing, retry, retry, ...follow, "hold", pickedUp, cancel,
    ]);
    assert.ok(starts().every(s => s.requestedEffort === "medium"));
    assert.equal(new Set(receipts.map(r => r.messageId)).size, receipts.length);
    assert.equal(events.filter(e => e.type === "delta").length, proof.streams.length);
  });
});
