import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { openT3 } from "../runtime.mjs";
import { bubble, closedSessions, interrupt, settled, stop, submit } from "./proof.ts";
import { permits, withShared } from "./shared.ts";

const read = "orchestration:read";
const operate = "orchestration:operate";

test("browser access is opt-in, separate from observer and MCP and revoked on close", async t => {
  for (const browser of [false, true]) {
    const root = await mkdtemp(resolve(".omb-scratch/T3-SHARED-1214-host-"));
    const runtime = await openT3({ root, onEvent() {}, browser });
    t.after(() => runtime.close());
    assert.equal(Boolean(runtime.inner), browser);
    if (runtime.inner) {
      const session = await runtime.inner.session();
      assert.equal(session.authenticated, true);
      assert.deepEqual(session.permissions, [read, operate]);
      assert.equal(session.sessionMethod, "bearer-access-token");
      assert.ok(!("token" in runtime.inner));
      assert.ok(runtime.inner.threadId);
    }
    await Promise.all([runtime.close(), runtime.close()]);
    assert.equal(closedSessions(root), 0);
    if (runtime.inner) await assert.rejects(runtime.inner.session());
    const db = new DatabaseSync(join(root, "t3/userdata/statev2.sqlite"), { readOnly: true });
    try {
      const scopes = db.prepare("SELECT subject, scopes FROM auth_sessions ORDER BY issued_at").all();
      assert.deepEqual(scopes.map(s => [s.subject, JSON.parse(String(s.scopes))]), [
        ["cli-issued-session", [read]], ["mcp-client", [read, operate]],
        ...(browser ? [["trial-browser", [read, operate]]] : []),
      ]);
    } finally {
      db.close();
    }
  }
});

test("browser RPC writes and thread subscriptions stay on the assigned thread", () => {
  const allowed = (tag: string, payload: object) => permits(JSON.stringify({ _tag: "Request", tag, payload }), "b", () => {});
  const dispatch = (type: string, threadId: string) => allowed("orchestration.dispatchCommand", { type, threadId });
  assert.equal(allowed("orchestration.subscribeThread", { threadId: "b" }), true);
  assert.equal(allowed("orchestration.subscribeThread", { threadId: "a" }), false);
  assert.equal(dispatch("run.interrupt", "a"), false);
  const stop = (runId: string) => allowed("orchestration.dispatchCommand", { type: "run.interrupt", threadId: "b", runId });
  assert.equal(stop("run:thread:b:ordinal:1"), true);
  assert.equal(stop("run:thread:a:ordinal:1"), false);
  assert.equal(stop("run:thread:b:ordinal:1:extra"), false);
  const action = (type: string, extra: object) => allowed("orchestration.dispatchCommand", {
    type, commandId: "one", threadId: "b", ...extra,
  });
  assert.equal(action("thread.stop", {}), true);
  assert.equal(action("thread.stop", { threadId: "a" }), false);
  assert.equal(action("thread.stop", { stopDelegatedTasks: true }), false);
  assert.equal(action("queued-run.start", { runId: "run:thread:b:ordinal:2" }), true);
  assert.equal(action("queued-run.start", { runId: "run:thread:a:ordinal:2" }), false);
  assert.equal(action("queued-run.start", {}), false);
  const send = (extra: object) => allowed("orchestration.dispatchCommand", {
    type: "message.dispatch", threadId: "b", attachments: [], dispatchMode: { type: "start_immediately" }, ...extra,
  });
  assert.equal(send({ senderThreadId: "a" }), false);
  assert.equal(send({ dispatchMode: { type: "steer_active", targetRunId: "run:thread:a:ordinal:1" } }), false);
  assert.equal(send({ modelSelection: { instanceId: "codex", model: "unsupported" } }), false);
  assert.equal(dispatch("thread.runtime-mode.set", "b"), false);
  assert.equal(dispatch("thread.delete", "b"), false);
  assert.equal(allowed("orchestration.launchThread", {}), false);
  assert.equal(allowed("server.updateSettings", {}), false);
  assert.equal(allowed("projects.writeFile", {}), false);
});

test("native top-level route and Wink run independently on the same isolated T3", { timeout: 90000 }, async () => {
  const calls = new Set<string>();
  const starts: { threadId: string; model: string; effort: string; requestedEffort?: string }[] = [];
  const runs: { threadId: string; status: string }[] = [];
  try {
    await withShared({
      audit(name) { calls.add(name); },
      afterClose(root) {
        assert.equal(closedSessions(root), 0);
        const db = new DatabaseSync(join(root, "t3/userdata/statev2.sqlite"), { readOnly: true });
        try {
          for (const row of db.prepare("SELECT payload_json FROM orchestration_v2_projection_runs").all()) {
            runs.push(JSON.parse(String(row.payload_json)));
          }
        } finally {
          db.close();
        }
        const entries = readFileSync(join(root, "fixture.ndjson"), "utf8").trim().split("\n");
        starts.push(...entries.map(line => JSON.parse(line)).filter(row => row.method === "turn/start"));
      },
      async mountInner({ page, host }) {
        assert.deepEqual(Object.keys(host).sort(), ["environmentId", "origin", "url"]);
        const response = await page.goto(host.url);
        assert.equal(response?.status(), 200);
        assert.equal(page.frames().length, 1);
        return page.locator('[contenteditable="true"]').first();
      },
      async drive({ wink, page, inner, host }) {
        await inner.waitFor();
        assert.equal(page.url(), host.url);
        assert.ok(await page.evaluate(() => !document.cookie && !location.search && !location.hash));
        await submit(wink, "Stop this draft.");
        await bubble(wink, "bot", "The draft is still in progress.").waitFor();
        await inner.click();
        await inner.pressSequentially("Native check");
        await inner.press("Enter");
        await page.getByText("reply Native check", { exact: true }).first().waitFor();
        await wink.locator(stop).waitFor();
        await interrupt(wink);
        await wink.getByText("Stopped", { exact: true }).waitFor();
        await submit(wink, "Wink check");
        await settled(wink, "reply Wink check");
        assert.equal(await bubble(wink, "bot", "Native check").count(), 0);
        await page.reload();
        await page.getByText("reply Native check", { exact: true }).first().waitFor();
        assert.equal(await page.getByText("reply Wink check", { exact: true }).count(), 0);
      },
    });
    assert.equal(new Set(runs.map(r => r.threadId)).size, 2);
    assert.deepEqual(runs.map(r => r.status).sort(), ["completed", "completed", "interrupted"]);
    assert.equal(starts.length, 3);
    assert.equal(starts[0].threadId, starts[2].threadId);
    assert.notEqual(starts[0].threadId, starts[1].threadId);
    assert.ok(starts.every(s => s.model === "gpt-5.4" && s.effort === "medium"));
    console.log("Two native thread IDs, three starts, zero live sessions", starts.map(s => [s.model, s.requestedEffort]));
  } finally {
    console.log("Native RPC methods", [...calls]);
  }
});
