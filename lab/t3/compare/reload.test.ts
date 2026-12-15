import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import type { Locator, Page } from "playwright";

const draft = ["Stop this draft.", "The draft is still in progress.", "Check the new draft."];
const review = ["Pause for review.", "Review underway.", "Check the new review."];
const hash = (text: string) => createHash("sha256").update(text).digest("hex");

async function once(rows: Locator, expected: string[], label: string) {
  const contents = await rows.allInnerTexts();
  assert.equal(contents.length, expected.length, label + " row count");
  for (const [i, text] of expected.entries()) {
    assert.ok(contents[i].includes(text), label + " missing " + text);
    assert.equal(contents.join("\n").split(text).length - 1, 1, label + " copies of " + text);
  }
}

function provider(root: string) {
  const lines = readFileSync(join(root, "fixture.ndjson"), "utf8").trim().split("\n");
  const turns = lines.map(line => JSON.parse(line)).filter(row => row.method.startsWith("turn/"));
  const threads = new Set<string>();
  for (const [first, , next] of [draft, review]) {
    for (const prompt of [first, next]) {
      const starts = turns.filter(row => row.method === "turn/start" && row.requestHash === hash(prompt));
      console.log(prompt, "exact starts", starts.length);
      assert.equal(starts.length, 1, prompt);
      assert.equal(starts[0].contextual, true);
    }
    const id = turns.find(row => row.requestHash === hash(first)).threadId;
    assert.ok(id);
    threads.add(id);
    const actions = turns.filter(row => row.threadId === id);
    assert.deepEqual(actions.map(row => [row.method, row.requestHash]), [
      ["turn/start", hash(first)], ["turn/interrupt", undefined], ["turn/start", hash(next)],
    ]);
    assert.ok(actions[1].turnId);
  }
  assert.equal(threads.size, 2);
  assert.equal(turns.length, 6);
  console.log("Two threads, each with start, interrupt, fresh start only");
}

test("both chats reload mid-stream, stop after reconnect and restart without replay", { timeout: 175000 }, async t => {
  const scratch = realpathSync(join(import.meta.dirname, "../../../.omb-scratch"));
  const home = mkdtempSync(join(scratch, "t3-reload-home-"));
  t.after(() => {
    assert.equal(dirname(home), scratch);
    assert.equal(realpathSync(home), home);
    rmSync(home, { recursive: true });
  });
  for (const key of ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "TMPDIR"]) {
    process.env[key] = home;
  }
  process.env.RAYON_NUM_THREADS = "2";
  process.env.GOMAXPROCS = "2";
  const { withConnected } = await import("./connected.mjs");
  const { controls, latest } = await import("../inner/controls.ts");
  const { bubble, interrupt, settled, stop, submit } = await import("./proof.ts");
  const { chromium } = await import("playwright");
  const launch = chromium.launch.bind(chromium);
  // Playwright otherwise adds --no-sandbox to the local headless shell.
  t.mock.method(chromium, "launch", (options: Parameters<typeof launch>[0] = {}) => {
    assert.equal(options.headless, true);
    assert.ok(options.args?.includes("--mute-audio"));
    return launch({ ...options, chromiumSandbox: true, args: [...(options.args ?? []), "--log-file=" + join(home, "chrome.log")] });
  });

  const errors: string[] = [];
  let subscriptions = 0;
  let inspected = false;
  await withConnected({
    source: "scripted",
    audit(event: string) {
      if (event === "orchestration.subscribeThread") subscriptions++;
    },
    async drive({ wink, page }: { wink: Page; page: Page }) {
      for (const view of [wink, page]) view.on("pageerror", error => errors.push(error.message));
      await page.getByRole("button", { name: "Dismiss", exact: true }).click();
      const { button, send } = controls(page);
      const stops = [wink.locator(stop), button("Stop generation")];
      async function check(stage: string, active: boolean, fresh = false) {
        await Promise.all([
          bubble(wink, "bot", fresh ? "reply " + draft[2] : draft[1]).waitFor(),
          latest(page, fresh ? "reply " + review[2] : review[1]),
          ...stops.map(control => control.waitFor({ state: active ? "visible" : "hidden" })),
        ]);
        for (const [view, texts, user, assistant] of [
          [wink, draft, '[data-orbit-message="user"] [data-orbit-message-content]', '[data-orbit-message="bot"] [data-orbit-message-content]'],
          [page, review, '[data-message-role="user"]', '[data-assistant-citation-source]'],
        ] as const) {
          const [first, partial, next] = texts;
          await once(view.locator(user), fresh ? [first, next] : [first], stage + " prompts");
          await once(view.locator(assistant), fresh ? [partial, "reply " + next] : [partial], stage + " replies");
        }
        console.log(stage, "both chats retained one copy of each prompt and reply, Stop visible =", active);
      }
      async function reload(stage: string, active: boolean) {
        const before = subscriptions;
        const [stream] = await Promise.all([
          wink.waitForResponse(r => new URL(r.url()).pathname === "/api/events"),
          wink.reload(), page.reload(),
        ]);
        assert.equal(stream.status(), 200);
        await check(stage, active);
        assert.ok(subscriptions > before, "native thread resubscribed");
      }

      await Promise.all([submit(wink, draft[0]), send(review[0])]);
      await check("Streaming", true);
      await reload("Reconnected", true);
      await Promise.all([interrupt(wink), stops[1].click()]);
      await Promise.all([
        wink.getByText("Stopped", { exact: true }).waitFor(),
        page.getByText(/Run interrupted/).last().waitFor(),
      ]);
      await check("Stopped", false);
      await reload("Reopened", false);
      await Promise.all([submit(wink, draft[2]), send(review[2])]);
      await settled(wink, "reply " + draft[2]);
      await check("Fresh turns", false, true);
    },
    inspectFixture(root: string) {
      provider(root);
      inspected = true;
    },
  });
  assert.ok(inspected);
  assert.deepEqual(errors, []);
});
