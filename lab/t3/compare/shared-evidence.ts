import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Page } from "playwright";
import { shootPicture } from "../../../.claude/skills/verify-wink/picture-shots.mjs";
import { closedSessions, stop } from "./proof.ts";

const hash = (text: string) => createHash("sha256").update(text).digest("hex");

export function evidence() {
  const dir = mkdtempSync(".omb-scratch/T3-SHARED-1214-ui-");
  console.log("Guarded A and B", dir);
  const file = join(dir, "events.jsonl");
  const errors: string[] = [];
  const calls = new Set<string>();
  const runs: { threadId: string; status: string }[] = [];
  const turns: { method: string; threadId: string; model?: string; requestedEffort?: string; inputHash?: string }[] = [];
  function trace(kind: string, data: object) {
    appendFileSync(file, JSON.stringify({ kind, ...data }) + "\n");
  }
  function observe(page: Page) {
    page.on("pageerror", error => errors.push(error.name));
    page.on("request", request => {
      const url = new URL(request.url());
      if (url.searchParams.has("wsTicket") || url.username || url.password ||
          request.headers().authorization) errors.push("Unexpected browser authorization");
    });
    page.on("requestfailed", request => {
      const path = new URL(request.url()).pathname;
      trace("blocked", { resource: path.endsWith("/history") ? "history"
        : path.startsWith("/api/observability/") ? "observability" : "other" });
    });
  }
  async function picture(page: Page, name: string, font?: string) {
    await shootPicture(page, join(dir, name + ".png"), dir, { font });
    const native = await page.locator("#root[data-wink-inner]").count() === 1;
    const selector = native ? "[data-message-role]" : "[data-orbit-message]";
    const rows = await page.locator(selector).evaluateAll(nodes => nodes.map(node => ({
      role: node.getAttribute("data-message-role") ?? node.getAttribute("data-orbit-message"),
      text: (node.querySelector("[data-orbit-message-content]") ?? node).textContent?.trim(),
    })));
    const busy = native ? await page.getByRole("button", { name: "Stop generation" }).isVisible()
      : await page.locator(stop).isVisible();
    trace("browser", { name, client: native ? "B" : "A", width: page.viewportSize()?.width, busy, rows });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  }
  function afterClose(root: string) {
    const liveSessions = closedSessions(root);
    assert.ok(!existsSync(join(root, "t3/userdata/server-runtime.json")));
    const log = readFileSync(join(root, "isolation.log"), "utf8");
    assert.equal(log.match(/^listen 127\.0\.0\.1 \d+$/gm)?.length, 1);
    const db = new DatabaseSync(join(root, "t3/userdata/statev2.sqlite"), { readOnly: true });
    try {
      for (const row of db.prepare("SELECT payload_json FROM orchestration_v2_projection_runs").all()) {
        const { threadId, status } = JSON.parse(String(row.payload_json));
        runs.push({ threadId, status });
      }
    } finally {
      db.close();
    }
    const children = new Set<number>();
    for (const line of readFileSync(join(root, "fixture.ndjson"), "utf8").trim().split("\n")) {
      const { pid, method, threadId, model, requestedEffort, inputHash } = JSON.parse(line);
      if (method === "exit") children.delete(pid);
      else children.add(pid);
      if (method.startsWith("turn/")) turns.push({ method, threadId, model, requestedEffort, inputHash });
    }
    trace("closed", { liveSessions, providersLeft: children.size, errors });
    assert.equal(children.size, 0);
    console.log("Host closed, zero active grants, all scripted providers exited");
  }
  function verify(threadId: string, lines: string[], mobile: string) {
    assert.deepEqual(errors, []);
    assert.ok(calls.has("full thread requested") && !calls.has("denied history"));
    assert.ok(calls.has("thread.stop") && calls.has("queued-run.start"));
    assert.equal(new Set(runs.map(r => r.threadId)).size, 2);
    assert.equal(new Set(turns.map(t => t.threadId)).size, 2);
    const a = ["Open the review.", "Stop this draft.", "Finish the review."];
    const b = ["Open the outline.", "Draft the report for Friday.", "Check the revised outline.",
      "Pause for review.", "Check the closing paragraph.", "hold", "failure", ...lines, mobile];
    const steering = ["Use Monday instead.", "Finish the outline."];
    const labels = new Map([...a, ...b, ...steering].map(text => [hash(text), text]));
    for (const [client, inputs] of [["A", a], ["B", b]] as const) {
      const id = turns.find(t => t.inputHash === hash(inputs[0]))?.threadId;
      assert.ok(id);
      const actions = turns.filter(t => t.threadId === id);
      const starts = actions.filter(t => t.method === "turn/start");
      const steers = actions.filter(t => t.method === "turn/steer");
      const statuses = runs.filter(r => (r.threadId === threadId) === (client === "B")).map(r => r.status);
      trace("thread", { client, statuses, actions: actions.map(t => ({
        method: t.method, model: t.model, requestedEffort: t.requestedEffort,
        input: t.inputHash && labels.get(t.inputHash),
      })) });
      assert.deepEqual(starts.map(t => t.inputHash), inputs.map(hash));
      assert.deepEqual(starts.map(t => [t.model, t.requestedEffort]),
        inputs.map((_, i) => [client === "B" && i >= 2 ? "gpt-5.5" : "gpt-5.4", "medium"]));
      assert.deepEqual(steers.map(t => t.inputHash), client === "A" ? [] : steering.map(hash));
      const index = actions.findIndex(t => t.method === "turn/interrupt");
      assert.equal(actions.filter(t => t.method === "turn/interrupt").length, 1);
      assert.equal(actions[index - 1].inputHash, hash(client === "A" ? "Stop this draft." : "Pause for review."));
      const expected: string[] = inputs.map(text => text === "failure" ? "failed"
        : text === "Stop this draft." || text === "Pause for review." ? "interrupted" : "completed");
      if (client === "A") expected.push("cancelled");
      assert.deepEqual(statuses.sort(), expected.sort());
    }
    console.log("Two threads, 17 ordered starts, two steers, one targeted interrupt per client");
    return runs.find(run => run.threadId !== threadId)!.threadId;
  }
  function audit(name: string) {
    calls.add(name);
    trace("rpc", { name });
  }
  return { trace, picture, observe, afterClose, audit, verify };
}
