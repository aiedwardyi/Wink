import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Page } from "playwright";
import { withChat } from "../chat/browser.ts";
import type { OpenT3, Receipt, RunEvent, Send } from "../chat/chat.ts";
import { openT3 } from "../runtime.mjs";

export const composer = "textarea[data-orbit-composer]";
export const stop = "[data-orbit-composer-stop]";
export const bubble = (page: Page, role: "user" | "bot", text: string) =>
  page.locator('[data-orbit-message="' + role + '"]').filter({ hasText: text });

export async function submit(page: Page, text: string, key = "Enter") {
  const input = page.locator(composer);
  await input.fill(text);
  const [res] = await Promise.all([
    page.waitForResponse(r => r.url().endsWith("/messages") && r.request().method() === "POST"),
    key === "tap" ? page.getByRole("button", { name: /^(Send message$|Tap to send now)/ }).tap() : input.press(key),
  ]);
  assert.equal(res.status(), 200, "send " + text);
  return res.request().postDataJSON().sendId as string;
}

export async function interrupt(page: Page) {
  const [res] = await Promise.all([
    page.waitForResponse(r => r.url().endsWith("/interrupt")),
    page.locator(stop).click(),
  ]);
  assert.equal(res.status(), 200);
  return res.json();
}

export async function settled(page: Page, text: string) {
  await bubble(page, "bot", text).last().waitFor();
  await page.locator(stop).waitFor({ state: "hidden" });
  assert.equal(await bubble(page, "bot", text).count(), 1);
}

export async function switchModel(page: Page) {
  await page.locator("[data-model-label]").click();
  await page.getByRole("button", { name: /Use a local model/ }).click();
  await page.locator('[data-custom-option="gpt-5.5"]').click();
  const [res] = await Promise.all([
    page.waitForResponse(r => r.request().method() === "PATCH" && r.request().postDataJSON()?.modelSelection),
    page.locator('[data-model-cell="gpt-5.5"]').click(),
  ]);
  assert.equal(res.status(), 200);
  const { bot } = await res.json();
  assert.equal(bot.busy, true);
  assert.equal(bot.modelSelection.model, "gpt-5.4");
  assert.equal(bot.pendingModelSelection.model, "gpt-5.5");
}

export function closedSessions(root: string) {
  const db = new DatabaseSync(join(root, "t3/userdata/statev2.sqlite"), { readOnly: true });
  try {
    const count = db.prepare("SELECT COUNT(*) AS n FROM auth_sessions WHERE revoked_at IS NULL").get();
    assert.equal(count?.n, 0);
    return count?.n;
  } finally {
    db.close();
  }
}

export function evidence(dir: string, engine: "codex" | "acp") {
  const file = join(dir, engine + ".jsonl");
  const record = (kind: string, data: object) => appendFileSync(file, JSON.stringify({ kind, ...data }) + "\n");
  const events: RunEvent[] = [];
  const streams: { id: string; partial: string }[] = [];
  const receipts: (Send & Receipt)[] = [];
  let root = "";
  const inputs = new Map<string, string>();
  const failures: string[] = [];
  function provider() {
    const rows = readFileSync(join(root, "fixture.ndjson"), "utf8").trim().split("\n").map(row => JSON.parse(row));
    return rows.filter(row => ["turn/start", "turn/steer", "turn/interrupt", "completed-on-interrupt",
      "session/prompt", "session/cancel"].includes(row.method)).map(row => ({
      method: row.method, model: row.model, effort: row.effort, requestedEffort: row.requestedEffort,
      input: inputs.get(row.inputHash),
    }));
  }
  const open: OpenT3 = async options => {
    root = options.root;
    const server = await openT3({ root, onEvent(event: RunEvent) {
      events.push(event);
      record("native", event);
      options.onEvent(event);
    } });
    return {
      async send(input) {
        inputs.set(createHash("sha256").update(input.text).digest("hex"), input.text);
        const receipt = await server.send(input);
        receipts.push({ ...input, ...receipt });
        record("receipt", { ...input, ...receipt });
        return receipt;
      },
      stop: server.stop,
      async close() {
        await server.close();
        record("closed", { liveSessions: closedSessions(root), provider: provider() });
      },
    };
  };
  function observe(page: Page) {
    page.on("pageerror", error => failures.push(error.name));
    page.on("response", res => {
      if (res.status() < 400) return;
      const path = new URL(res.url()).pathname;
      record("http", { path, status: res.status() });
      if (path.endsWith("/prewarm") && res.status() === 501) return;
      if ((path.endsWith("/interrupt") || path.endsWith("/edit")) && res.status() === 409) return;
      failures.push(res.status() + " " + path);
    });
  }
  async function capture(page: Page, label: string) {
    const rows = await page.locator("[data-orbit-message]").evaluateAll(nodes =>
      nodes.map(node => ({ role: node.getAttribute("data-orbit-message"),
        text: node.querySelector("[data-orbit-message-content]")?.textContent?.trim() ?? "" })));
    record("browser", { label, rows, busy: await page.locator(stop).isVisible(),
      model: await page.locator("[data-model-label]").innerText(), draft: await page.locator(composer).inputValue() });
    return rows;
  }
  async function run(drive: Parameters<typeof withChat>[1]) {
    await withChat(open, drive, {
      engine,
      onDelta(event, partial) {
        streams.push({ id: event.messageId, partial });
        record("bridge", { ...event, partial });
      },
    });
    assert.deepEqual(failures, []);
  }
  return { run, events, streams, receipts, provider, capture, observe, record };
}
