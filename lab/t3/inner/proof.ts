import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { stageHost } from "./stage.ts";
import { DatabaseSync } from "node:sqlite";
import { chromium, type Browser, type Page } from "playwright";
import { pictureContext, shootPicture } from "../../../.claude/skills/verify-wink/picture-shots.mjs";
import { mountInner } from "./mount.ts";
import { controls, earlier, latest } from "./controls.ts";

const evidence = await mkdtemp(resolve(".omb-scratch/T3-INNER-1214.evidence-"));
console.log(evidence);
const root = join(evidence, "trial");
const home = process.env.WINK_VERIFY_ROOT;
if (!home || !process.argv[2] || process.env.USERPROFILE !== home || process.env.HOME !== home ||
  !home.startsWith(resolve(".omb-scratch/T3-INNER-1214.home-"))) throw new Error("Use verify.ts");
const { startServer, session } = await stageHost(process.argv[2], home);
const host = await startServer(root);

const lastLine = "Ready to share the second draft.";
let historyPages = 0;

async function open(browser: Browser, threadId: string, width?: number) {
  const context = await browser.newContext({
    ...pictureContext(width), serviceWorkers: "block", permissions: [],
    acceptDownloads: false, locale: "en-US", colorScheme: "light",
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  page.on("response", response => {
    if (new URL(response.url()).pathname.endsWith("/history") && response.ok()) historyPages++;
  });
  const panel = await mountInner({ page, host, threadId });
  assert.ok((await context.cookies(host.origin)).some(c => c.httpOnly && c.sameSite === "Strict"));
  // The limited session causes T3's permissions notice. Leave its grants alone.
  await page.getByRole("button", { name: "Dismiss", exact: true }).click();
  return { page, panel };
}

async function picture(page: Page, name: string, font?: string) {
  await shootPicture(page, join(evidence, name + ".png"), evidence, { font });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
}

async function exercise(page: Page, panel: Awaited<ReturnType<typeof mountInner>>, threadId: string, other: string) {
  const { send, button, changeModel, queue } = controls(page);

  await latest(page, "reply Check the first draft.");
  await send("hold");
  await latest(page, "reply");
  const stop = button("Stop generation");
  await stop.waitFor();
  await picture(page, "stream");
  await send("Shorten the introduction.");
  await latest(page, "reply Shorten the introduction.");
  await stop.waitFor({ state: "hidden" });
  console.log("Partial reply, active Stop and native steer confirmed");

  await changeModel();
  await send("Check the new model.");
  await latest(page, "reply Check the new model.");
  await page.getByText(/gpt-5\.4 → gpt-5\.5/).first().waitFor();
  await send("hold");
  await stop.waitFor();
  await queue("Put this line in the queue.");
  await picture(page, "queue");
  await stop.click();
  await stop.waitFor({ state: "hidden" });
  await page.getByText(/Run interrupted/).last().waitFor();
  await button(/Send now/).click();
  await latest(page, "reply Put this line in the queue.");
  console.log("Model divider, queue, interruption and Send now confirmed");

  await send("failure");
  await page.getByText(/Scripted failure/).first().waitFor();
  await picture(page, "failure");
  assert.equal(await button(/Retry/).count(), 0);
  await button("Dismiss error").click();
  const failed = page.locator('[data-message-role="user"]').filter({ hasText: "failure" });
  await failed.hover();
  await failed.getByRole("button", { name: "Edit from here" }).click();
  await button("Revert and keep changes").click();
  await page.getByText(/provider could not roll back/).first().waitFor();
  await picture(page, "rollback");
  await button("Dismiss error").click();
  await send("Ready for review.");
  await latest(page, "reply Ready for review.");
  console.log("No Retry button, rollback rejected by the provider, separate new send confirmed");

  const doc = await page.locator("html").elementHandle();
  for (let i = 0; i < 3; i++) {
    await panel.showThread(other);
    await latest(page, "reply Last line of the second draft.");
    await panel.showThread(threadId);
    await latest(page, "reply Ready for review.");
    assert.ok(await doc?.evaluate(el => el.isConnected));
    console.log("Same document round trip", i + 1);
  }
  await panel.showThread(other);
  await latest(page, "reply Last line of the second draft.");

  // T3's first history window covers ten user turns. MCP messages alone are agent turns.
  const lines = Array.from({ length: 10 }, (_, i) => "Review paragraph " + (i + 1) + ".");
  lines.push("Keep the heading short enough for a phone.", "Check the final sentence for clarity.", lastLine);
  for (const line of lines) {
    await send(line);
    await latest(page, "reply " + line);
    await button("Submit message").waitFor();
  }
  await picture(page, "desktop");
}

async function older(page: Page) {
  await latest(page, "reply " + lastLine);
  await earlier(page, "reply First line of the second draft.");
  await picture(page, "older");
  assert.ok(historyPages > 0, "No native history response");
  console.log("Earlier reply visible, history pages received", historyPages);
}

async function inspect(browser: Browser, threadId: string, other: string) {
  const desktop = await open(browser, threadId);
  try {
    await exercise(desktop.page, desktop.panel, threadId, other);
  } catch (error) {
    await desktop.page.screenshot({ path: join(evidence, "exercise-failed.png") });
    throw error;
  } finally {
    await desktop.panel.dispose();
  }
  historyPages = 0;
  for (const width of [undefined, 360, 392]) {
    const { page, panel } = await open(browser, other, width);
    try {
      if (width === undefined) {
        await older(page);
      } else {
        await latest(page, "reply " + lastLine);
        if (width === 392) {
          const message = "이 문장도 확인해 주세요.";
          await page.getByTestId("composer-editor").tap();
          await page.keyboard.insertText(message);
          await page.getByRole("button", { name: "Submit message" }).tap();
          await latest(page, "reply " + message);
          await picture(page, "phone-392");
          await picture(page, "phone-392-Verdana", "Verdana");
          await latest(page, "reply " + message);
          console.log("Phone tap and Korean reply confirmed");
        } else {
          await picture(page, "phone-360");
        }
      }
    } catch (error) {
      await page.screenshot({ path: join(evidence, "inspection-failed.png") });
      throw error;
    } finally {
      await panel.dispose();
    }
  }
}

try {
  const tools = await session(host);
  try {
    const { projects } = await tools.call("t3_project_list", {});
    const project = projects.find((entry: { workspaceRoot: string }) => entry.workspaceRoot === host.cwd);
    assert.ok(project, "Missing trial project");
    const launch = (title: string) => tools.call("t3_thread_launch", {
      projectId: project.id, clientRequestId: randomUUID(), title, generateTitle: false,
      runtimeMode: "approval-required", workspaceStrategy: { type: "root" },
      modelSelection: { instanceId: "codex", model: "gpt-5.4" },
    });
    const { threadId } = await launch("Wink");
    const { threadId: other } = await launch("Second draft");
    const seed = async (id: string, message: string) => {
      const { runId } = await tools.call("t3_thread_send", {
        threadId: id, message, mode: "queue", clientRequestId: randomUUID(),
      });
      const waited = await tools.call("t3_thread_wait", { threadId: id, runId, timeoutMs: 8000 });
      assert.equal(waited.timedOut, false);
    };
    await seed(threadId, "Check the first draft.");
    await seed(other, "First line of the second draft.");
    await seed(other, "Last line of the second draft.");
    const browser = await chromium.launch({
      headless: true, executablePath: resolve(".omb-scratch/chromium/chrome-headless-shell.exe"),
      args: ["--mute-audio", "--deny-permission-prompts", "--disable-background-networking",
        "--disable-component-update", "--disable-sync", "--no-proxy-server",
        "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
    });
    try {
      await inspect(browser, threadId, other);
    } finally {
      await browser.close();
    }
  } finally {
    await tools.close();
  }
} catch (error) {
  const location = (error as Error).stack?.match(/proof\.ts:\d+:\d+/)?.[0];
  console.error("Trial failed", (error as Error).name, location);
  process.exitCode = 1;
} finally {
  await host.close();
  const dir = join(root, "t3/userdata");
  await assert.rejects(readFile(join(dir, "server-runtime.json")), { code: "ENOENT" });
  const db = new DatabaseSync(join(dir, "statev2.sqlite"), { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM auth_sessions WHERE revoked_at IS NULL").get()?.n, 0);
  } finally {
    db.close();
  }
  const audit = await readFile(join(root, "isolation.log"), "utf8");
  assert.deepEqual(audit.match(/^listen .*$/gm), ["listen 127.0.0.1 " + new URL(host.origin).port]);
  const records = (await readFile(join(root, "fixture.ndjson"), "utf8")).trim().split("\n")
    .map((line): { pid: number; method: string; model?: string } => JSON.parse(line));
  for (const pid of new Set(records.map(row => row.pid))) {
    assert.equal(records.findLast(row => row.pid === pid)?.method, "exit");
  }
  if (!process.exitCode) {
    assert.equal(records.filter(row => row.method === "turn/start").length, 23);
    assert.equal(records.filter(row => row.method === "turn/steer").length, 1);
    assert.equal(records.filter(row => row.method === "turn/interrupt").length, 1);
    assert.ok(records.some(row => row.method === "turn/start" && row.model === "gpt-5.5"));
  }
  console.log("Host closed, fixtures exited and sessions revoked");
}
