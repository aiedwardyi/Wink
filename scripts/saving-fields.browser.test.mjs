import { createRequire } from "node:module";
import { Readable } from "node:stream";
import { build } from "esbuild";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createBotChatRoutes } from "../server/bot-chat-routes.ts";
import { _resetSteerQueue, cancelSteeredMessage, queueSteeredMessage, waitingSends } from "../server/steer-queue.ts";
import { Store } from "../server/store.ts";

describe.skipIf(!process.env.PLAYWRIGHT)("words typed during a save", () => {
  let browser, script, context, page, box;
  const errors = [];
  beforeAll(async () => {
    const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT);
    const bundle = await build({
      entryPoints: ["scripts/saving-fields.jsx"], bundle: true, write: false, jsx: "automatic", format: "esm",
      loader: { ".css": "empty", ".svg": "dataurl", ".webp": "empty", ".mp4": "empty", ".png": "empty", ".jpg": "empty" }, define: { "process.env.NODE_ENV": '"production"', "import.meta.env": "{}", "import.meta.glob": "Object" },
    });
    script = bundle.outputFiles[0].text;
    browser = await chromium.launch({ headless: true, args: ["--mute-audio"] });
  });
  afterAll(() => browser?.close());

  const ready = (tab) => tab.waitForFunction(() => window.state?.bots.length);
  const open = async (view, tab = page) => {
    await ready(tab);
    await tab.evaluate((name) => window.show(name), view);
  };
  const written = (index = 0, tab = page) => tab.waitForFunction((i) => window.writes.length > i, index);
  const answer = (body, status = 200, index = 0, tab = page) => tab.evaluate(([i, body, status]) => window.writes[i].answer(body, status), [index, body, status]);
  const saved = () => page.evaluate(() => window.saved());
  const settled = () => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));

  beforeEach(async () => {
    context = await browser.newContext({ reducedMotion: "reduce" });
    context.on("page", (tab) => tab.on("pageerror", (error) => errors.push(error.message)));
    await context.route("**/*", (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/") return route.fulfill({ contentType: "text/html", body: '<div id="app"></div><script type="module" src="/check.js"></script>' });
      if (path === "/check.js") return route.fulfill({ contentType: "text/javascript", body: script });
      return route.abort();
    });
    page = await context.newPage();
    await page.goto("http://127.0.0.1/");
    expect(errors).toEqual([]);
    box = page.locator("[data-orbit-composer]");
  });
  afterEach(async () => {
    await context?.close();
    expect(errors.splice(0)).toEqual([]);
  });

  it("sends a restored reply outside the last 200 rows", async () => {
    await open("box");
    await page.locator("#quote").click();
    await box.fill("Use this one");
    await page.evaluate(() => sessionStorage.setItem("short", "yes"));
    await page.reload();
    await open("box");
    expect(await box.inputValue()).toBe("Use this one");
    await box.press("Enter");
    await written();
    expect(await page.evaluate(() => window.writes[0].body)).toMatchObject({ text: "Use this one", replyToId: "row19" });
  });

  it("sends just the preview and leaves later changes in the terminal user's draft", async () => {
    await page.evaluate(() => {
      window.read = Promise.withResolvers();
      window.ogb = { terminal: { readBot: () => window.read.promise, sendBot: async (_, line) => { window.sent = line.text; } } };
    });
    await open("box");
    await box.fill("version");
    await page.getByLabel("Send to terminal").click();
    await box.fill("version and more");
    await page.evaluate(() => window.read.resolve({ sessionId: "s", generation: 1, cwd: "/old", state: "running" }));
    await page.getByRole("dialog").getByText("Send to terminal", { exact: true }).click();
    await page.getByRole("dialog").waitFor({ state: "hidden" });
    expect(await page.evaluate(() => window.sent)).toBe("version");
    expect([await box.inputValue(), await saved()]).toEqual(["version and more", "version and more"]);
  });

  it.each(["before", "after", "after first save", "before first save"])("keeps the other tab's conflict %s typing a second edit", async (when) => {
    const other = await context.newPage();
    await other.goto(page.url());
    for (const tab of [page, other]) {
      await ready(tab);
      await tab.evaluate(() => window.memory.openMemory("blue", { text: "base", revision: "r0" }, 1));
    }
    const edit = (tab, words) => tab.evaluate((text) => {
      window.memory.editMemory("blue", text);
      window.flight = window.memory.flushMemory("blue");
    }, words);
    await edit(page, "A first");
    const first = async () => {
      await answer({ revision: "r1", truncated: false });
      await page.evaluate(() => window.flight);
    };
    if (when === "after first save") await first();
    if (when === "after") await edit(page, "A second");
    await edit(other, "B notes");
    await answer({ text: "A first", revision: "r1" }, 409, 0, other);
    await other.evaluate(() => window.flight);
    await other.close();
    if (when === "before first save") await first();
    if (when !== "after") await edit(page, "A second");
    if (when === "before" || when === "after") await first();
    await written(1);
    expect(await page.evaluate(() => window.writes[1].body)).toEqual({ text: "A second", baseRevision: "r1" });
    await answer({ revision: "r2", truncated: false }, 200, 1);
    await page.waitForFunction(() => window.memory.memoryDraft("blue") === null);
    await page.reload();
    await ready(page);
    expect(await page.evaluate(() => window.memory.memoryDraft("blue"))).toBe("B notes");
  });

  it.each(["account", "room", "details", "repair"])("keeps %s across a disconnect, a second window and a restart", async (view) => {
    const edit = async (tab) => {
      await open(view, tab);
      if (view === "account") await tab.locator("[data-edit-name]").click();
      if (view === "repair") await tab.locator("[data-folder-fix] button").click();
      return tab.locator("form input");
    };
    const input = await edit(page);
    const first = view === "account" ? "Blue" : "/blue";
    const next = view === "account" ? "River" : "/river";
    await input.fill(first);
    await input.evaluate((node) => { node.form.requestSubmit(); node.form.requestSubmit(); });
    await written();
    await input.fill(next);
    await open("");
    await input.waitFor({ state: "detached" });
    await page.evaluate(() => window.writes[0].offline());
    await settled();
    expect(await page.evaluate(() => window.writes.length)).toBe(1);
    await page.reload();
    await edit(page);
    expect(await input.inputValue()).toBe(next);
    await input.press("Enter");
    await written();
    const other = await context.newPage();
    await other.goto(page.url());
    const theirs = await edit(other);
    await theirs.fill(first);
    await answer({ id: "a", nickname: "River", name: "River", bot: { id: "blue", cwd: next }, group: { id: "club", cwd: next } });
    await settled();
    await other.reload();
    await edit(other);
    expect(await theirs.inputValue()).toBe(first);
  });

  it("keeps the account editor open on a changed nickname", async () => {
    await open("account");
    await page.locator("[data-edit-name]").click();
    const input = page.locator("form input");
    await input.fill("Sam");
    await input.press("Enter");
    await written();
    await input.fill("Samuel");
    await answer({ id: "a", name: "Sam", nickname: "Sam" });
    await settled();
    expect(await input.evaluateAll((inputs) => inputs.map((field) => field.value))).toEqual(["Samuel"]);
    await input.press("Enter");
    await written(1);
    expect(await page.evaluate(() => window.writes[1].body)).toEqual({ nickname: "Samuel" });
  });

  it.each(["room", "details", "repair"])("keeps a later phone folder edit in %s", async (view) => {
    await page.setViewportSize({ width: 390, height: 820 });
    await open(view);
    if (view === "repair") await page.locator("[data-folder-fix] button").click();
    const input = page.locator("form input");
    await input.fill("/blue");
    await input.press("Enter");
    await written();
    await input.fill("/blue/review");
    await answer({ bot: { id: "blue", cwd: "/blue" } });
    await settled();
    expect(await input.evaluateAll((inputs) => inputs.map((field) => field.value))).toEqual(["/blue/review"]);
    await input.press("Enter");
    await written(1);
    expect(await page.evaluate(() => window.writes[1].body)).toEqual({ cwd: "/blue/review" });
  });

  it.each([["Instructions", "textarea[aria-label=Instructions]"], ["name", "input[aria-label=Name]"], ["title", 'input[placeholder="The job, in a few words"]']])("reopens refused bot %s after Details closed", async (_, selector) => {
    await open("details");
    const input = page.locator(selector);
    await input.fill("Put dates first");
    await written();
    await open("");
    await input.waitFor({ state: "detached" });
    await answer({ error: "refused" }, 400);
    await page.waitForFunction(() => window.state.error);
    await open("details");
    expect(await input.inputValue()).toBe("Put dates first");
  });

  it.each(["alarm", "setup", "newBot", "newGroup", "link", "rename"])("submits %s once on two fast presses", async (view) => {
    await open(view);
    const submit = (field) => field.evaluate((input) => { input.form.requestSubmit(); input.form.requestSubmit(); });
    const twice = (button) => button.evaluate((node) => { node.click(); node.click(); });
    if (view === "alarm") {
      await page.getByText("Alarms", { exact: true }).click();
      await page.getByText("Add alarm", { exact: true }).click();
      await page.locator("input[name=name]").fill("Lunch");
      const prompt = page.locator("textarea[name=prompt]");
      await prompt.fill("Print");
      await submit(prompt);
    } else if (view === "newGroup") {
      await page.getByLabel("Name your group").fill("Hall");
      await page.getByRole("checkbox").first().click();
      await twice(page.getByRole("button", { name: "Create", exact: true }));
    } else if (view === "link") {
      await page.locator("[data-guest-link-row]").click();
      await page.locator("[data-guest-link-name] input").fill("club");
      await twice(page.locator("[data-guest-create]"));
    } else if (view === "rename") {
      const input = page.locator("input");
      await input.fill("Blue");
      await input.evaluate((node) => {
        for (let i = 0; i < 2; i++) node.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      });
    } else {
      const input = view === "setup" ? page.getByTestId("room-setup").locator("input").first() : page.locator("#create-bot-name");
      await input.fill(view === "setup" ? "/first" : "New");
      await submit(input);
    }
    await written();
    await settled();
    expect(await page.evaluate(() => window.writes.length)).toBe(1);
  });

  it.each(["group redraw", "terminal"])("ends the previous dictation on %s", async (mode) => {
    await page.addInitScript(() => {
      window.ogb = {
        platform: "darwin", speechStart() {}, speechStop() {},
        onSpeechTranscript(fn) { window.transcript = fn; return () => {}; },
        onSpeechEnd(fn) { window.end = fn; return () => {}; },
        terminal: { readBot: async () => ({ sessionId: "s", generation: 1, cwd: "/old", state: "running" }), sendBot: async () => {} },
      };
    });
    await page.reload();
    await open(mode === "terminal" ? "box" : "groupBox");
    await page.getByLabel("Start dictation").click();
    await page.waitForFunction(() => !!window.transcript);
    await page.evaluate(() => window.transcript({ text: "Listen", partial: true }));
    await settled();
    if (mode === "terminal") {
      await page.getByLabel("Send to terminal").click();
      await page.getByRole("dialog").getByText("Send to terminal", { exact: true }).click();
      await page.getByRole("dialog").waitFor({ state: "hidden" });
    } else {
      await box.fill("Next question");
      await open("redraw");
    }
    await settled();
    await page.evaluate(() => { window.transcript({ text: "Listen now" }); window.end({ code: 0 }); });
    await settled();
    expect(await box.inputValue()).toBe(mode === "terminal" ? "" : "Next question");
  });

  it("shows the last accepted name after cancelling a later edit", async () => {
    await open("account");
    await page.locator("[data-edit-name]").click();
    const input = page.locator("form input");
    await input.fill("Finn");
    await input.press("Enter");
    await written();
    await input.fill("Finley");
    await answer({ id: "a", nickname: "Finn", name: "Finn" });
    await settled();
    await input.press("Escape");
    expect(await page.locator("[data-account-name]").textContent()).toBe("Finn");
  });

  it("keeps a new group name when a previous name is confirmed", async () => {
    await open("group");
    const rename = page.getByLabel("Rename", { exact: true }).first();
    const input = page.locator("input[aria-label=Name]");
    await rename.click();
    await input.fill("First");
    await input.press("Enter");
    await written();
    await rename.click();
    await input.fill("Next");
    await answer({ group: { id: "club", name: "First" } });
    await settled();
    await page.reload();
    await open("group");
    await rename.click();
    expect(await input.inputValue()).toBe("Next");
  });

  it("ignores the last Mac transcript after sending a partial and starting a line", async () => {
    await page.addInitScript(() => {
      window.ogb = {
        platform: "darwin", speechStart() {}, speechStop() {},
        onSpeechTranscript(fn) { window.transcript = fn; return () => {}; },
        onSpeechEnd(fn) { window.end = fn; return () => {}; },
      };
    });
    await page.reload();
    await open("box");
    await page.getByLabel("Start dictation").click();
    await page.waitForFunction(() => !!window.transcript);
    await page.evaluate(() => window.transcript({ text: "The blue box", partial: true }));
    await page.waitForFunction(() => document.querySelector("[data-orbit-composer]")?.value === "The blue box");
    await box.press("Enter");
    await written();
    expect(await page.evaluate(() => window.writes[0].body.text)).toBe("The blue box");
    await box.fill("Next question");
    await page.evaluate(() => { window.transcript({ text: "The blue box.", partial: false }); window.end({ code: 0 }); });
    await settled();
    expect([await box.inputValue(), await saved()]).toEqual(["Next question", "Next question"]);
  });

  it("reopens a question after correcting and withdrawing the waiting answer", async () => {
    const store = new Store(() => ({ instanceId: "test", model: "ink" }));
    const { id, threadId } = store.createBot({}, { seedMessages: false });
    const asked = store.appendMessage(threadId, { role: "bot", kind: "options", card: { title: "Question", subtitle: "Continue?", askUser: true, staysOpen: true, options: ["Yes", "No"] } });
    const routes = createBotChatRoutes({ store, cfg: {}, botHasActiveTurn: () => true, noteTalked() {}, broadcast() {} });
    const question = async () => {
      await page.evaluate((rows) => { window.rows = rows; }, store.messagesFor(threadId));
      await open("question");
      return page.locator("[data-ask-user-record]").getAttribute("data-ask-user-record");
    };
    await page.exposeFunction("pick", (answer) => {
      queueSteeredMessage(id, threadId, answer, { answersCard: asked.id, after: true }, store);
      store.patchMessage(threadId, asked.id, { card: { ...asked.card, answered: answer } });
    });
    try {
      expect(await question()).toBe("waiting");
      await page.getByText("Yes", { exact: true }).click();
      await page.reload();
      expect(await question()).toBe("answered");
      const [{ queueId }] = waitingSends()[threadId];
      const req = Readable.from([JSON.stringify({ text: "No" })]);
      await routes.edit(req, { writeHead() {}, end() {} }, ["", id, queueId]);
      expect(cancelSteeredMessage(id, queueId, store).send.text).toBe("No");
      expect(store.messagesFor(threadId).some((line) => line.answersCard)).toBe(false);
      await page.reload();
      expect(await question()).toBe("waiting");
      expect(await page.getByText("No", { exact: true }).isEnabled()).toBe(true);
    } finally {
      _resetSteerQueue();
    }
  });

  it("an earlier Save cannot close a reopened account with different words", async () => {
    await open("account");
    await page.locator("[data-edit-name]").click();
    const field = page.locator("form input");
    await field.fill("First");
    await field.press("Enter");
    await written();
    await field.press("Escape");
    await page.locator("[data-edit-name]").click();
    await field.fill("Second");
    await answer({ id: "a", name: "First", nickname: "First" });
    await settled();
    expect(await field.evaluateAll((inputs) => inputs.map((input) => input.value))).toEqual(["Second"]);
  });

  it("submits once and keeps a refused name through a page reload", async () => {
    await open("account");
    await page.locator("[data-edit-name]").click();
    const field = page.locator("form input");
    await field.fill("Finn");
    await field.evaluate((input) => { input.form.requestSubmit(); input.form.requestSubmit(); });
    await written();
    await answer({ code: "taken" }, 409);
    await page.getByRole("alert").waitFor();
    expect(await page.evaluate(() => window.writes.length)).toBe(1);
    expect(await field.inputValue()).toBe("Finn");
    await page.reload();
    await open("account");
    await page.locator("[data-edit-name]").click();
    expect(await field.inputValue()).toBe("Finn");
  });

  it.each(["Leave me here", "version"])("keeps the other tab's %s when a terminal preview is sent", async (words) => {
    await page.evaluate(() => {
      window.read = Promise.withResolvers();
      window.ogb = { terminal: { readBot: () => window.read.promise, sendBot: async () => {} } };
    });
    await open("box");
    await box.fill("version");
    await page.getByLabel("Send to terminal").click();
    const other = await context.newPage();
    await other.goto(page.url());
    await open("box", other);
    await other.locator("#quote").click();
    await other.locator("[data-orbit-composer]").fill("Different");
    await other.locator("[data-orbit-composer]").fill(words);
    await page.evaluate(() => window.read.resolve({ sessionId: "s", generation: 1, cwd: "/old", state: "running" }));
    await page.getByRole("dialog").getByText("Send to terminal", { exact: true }).click();
    await page.getByRole("dialog").waitFor({ state: "hidden" });
    expect(await saved()).toBe(words);
  });

  it("leaves the edited PC name open after a response", async () => {
    await open("devices");
    await page.locator("[data-device-tag]").click();
    await page.getByLabel("Rename this PC").click();
    const input = page.locator("input");
    await input.fill("Green");
    await input.press("Enter");
    await written();
    await input.fill("Green One");
    await answer({});
    await settled();
    expect(await input.evaluateAll((inputs) => inputs.map((input) => input.value))).toEqual(["Green One"]);
  });

  it("keeps the next voice key in the box and out of storage", async () => {
    await open("voice");
    const input = page.getByLabel("ElevenLabs Key");
    await input.fill("sample-first");
    await input.press("Enter");
    await written();
    await input.fill("sample-second");
    await answer({ saved: true, config: { tts: { provider: "elevenlabs" } } });
    await settled();
    expect(await input.inputValue()).toBe("sample-second");
    expect(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))).not.toContain("sample-second");
  });

  it("keeps a revised file name and submits it against the renamed path", async () => {
    await open("rename");
    const input = page.locator("input");
    await input.fill("Blue");
    await input.press("Enter");
    await written();
    await input.fill("Blue Meadow");
    await answer({ path: "Blue.txt" });
    await settled();
    expect(await input.evaluateAll((inputs) => inputs.map((input) => input.value))).toEqual(["Blue Meadow"]);
    await input.press("Enter");
    await written(1);
    expect(await page.evaluate(() => window.writes[1].body)).toEqual({ path: "Blue.txt", name: "Blue Meadow.txt" });
  });

  it("retains alarm instructions typed during creation", async () => {
    await open("alarm");
    await page.getByText("Alarms", { exact: true }).click();
    await page.getByText("Add alarm", { exact: true }).click();
    await page.locator("input[name=name]").fill("Lunch");
    const field = page.locator("textarea[name=prompt]");
    await field.fill("Print");
    await page.locator("form button[type=submit]").click();
    await written();
    await field.fill("Print a menu");
    await answer({});
    await settled();
    expect(await field.evaluateAll((inputs) => inputs.map((input) => input.value))).toEqual(["Print a menu"]);
  });

  it("keeps edits made after pressing Create when the sheet opens again", async () => {
    await open("newBot");
    const name = page.locator("#create-bot-name");
    const folder = page.locator("#create-bot-folder");
    await name.fill("One");
    await folder.fill("/first");
    await name.press("Enter");
    await written();
    await name.fill("Two");
    await folder.fill("/second");
    await answer({ bot: { id: "second", name: "One", messages: [], threadId: "two", modelSelection: { instanceId: "test", model: "ink" } } });
    await name.waitFor({ state: "detached" });
    await open("newBot");
    expect([await name.inputValue(), await folder.inputValue()]).toEqual(["Two", "/second"]);
  });

  it.each(["account", "room"])("shows a refusal after reopening %s", async (name) => {
    const edit = async () => {
      await open(name);
      if (name === "account") await page.locator("[data-edit-name]").click();
    };
    await edit();
    const input = page.locator("form input");
    const words = name === "room" ? "/blue" : "Sam";
    await input.fill(words);
    await input.press("Enter");
    await written();
    await open("");
    await input.waitFor({ state: "detached" });
    await edit();
    await input.waitFor();
    await answer({ code: "taken", error: "refused" }, 409);
    await settled();
    expect(await input.inputValue()).toBe(words);
    expect((await page.getByRole("alert").allTextContents()).join("")).not.toBe("");
  });

  it.each([200, 409])("allows the revised file name after the first rename returns %i", async (status) => {
    await open("rename");
    const input = page.locator("input");
    await input.fill("Blue");
    await input.press("Enter");
    await written();
    await input.fill("Blue Meadow");
    await answer(status === 200 ? { path: "Blue.txt" } : { error: "refused", code: "exists" }, status);
    await settled();
    if (status === 200) {
      await page.evaluate(() => sessionStorage.currentPath = "Blue.txt");
      await page.reload();
      await open("rename");
    }
    expect(await input.inputValue()).toBe("Blue Meadow");
    expect(await page.getByRole("button", { name: "Rename", exact: true }).isEnabled()).toBe(true);
  });

  it("retains a revised alarm through close and restart", async () => {
    const edit = async () => {
      await open("alarm");
      await page.getByText("Alarms", { exact: true }).click();
      await page.getByText("Add alarm", { exact: true }).click();
    };
    await edit();
    const name = page.locator("input[name=name]");
    const field = page.locator("textarea[name=prompt]");
    await name.fill("Lunch");
    await field.fill("Print");
    await page.locator("form button[type=submit]").click();
    await written();
    await field.fill("Print a menu");
    await open("");
    await answer({});
    await settled();
    await page.reload();
    await edit();
    expect([await name.inputValue(), await field.inputValue()]).toEqual(["Lunch", "Print a menu"]);
  });

  it("sends only this guest tab's own words after both tabs type", async () => {
    const other = await context.newPage();
    await other.goto(page.url());
    await open("guest");
    await open("guest", other);
    await page.locator("textarea").fill("My line");
    await page.locator("textarea").dispatchEvent("compositionstart");
    await other.locator("textarea").fill("Other line");
    await settled();
    await page.locator("textarea").dispatchEvent("compositionend");
    await page.locator("button[type=submit]").click();
    expect.soft(await page.evaluate(() => window.posts)).toEqual(["My line"]);
    await other.reload();
    await open("guest", other);
    expect(await other.locator("textarea").inputValue()).toBe("Other line");
  });

  it("keeps the next guest line on reload while the prior post is out", async () => {
    await open("guest");
    const input = page.locator("textarea");
    await input.fill("First");
    await page.locator("button[type=submit]").click();
    await input.fill("Next");
    expect(await page.evaluate(() => window.posts)).toEqual(["First"]);
    await page.reload();
    await open("guest");
    expect(await input.inputValue()).toBe("Next");
  });

  it("leaves the changed name for the next group when Create finishes", async () => {
    await open("newGroup");
    const name = page.getByLabel("Name your group");
    await name.fill("Hall");
    await page.getByRole("checkbox").first().click();
    await page.getByRole("button", { name: "Create", exact: true }).click();
    await written();
    await name.fill("Library");
    await answer({ group: { id: "two", threadId: "second", name: "Hall", messages: [], memberIds: ["blue"], defaultResponder: { kind: "everyone" } } });
    await name.waitFor({ state: "detached" });
    await open("newGroup");
    expect(await name.inputValue()).toBe("Library");
  });

  it("keeps both group setup edits made after Save in Details", async () => {
    await open("setup");
    const setup = page.getByTestId("room-setup");
    await setup.locator("input").first().fill("/first");
    await setup.locator("textarea").fill("Ask");
    await setup.locator("button[type=submit]").click();
    await written();
    await setup.locator("input").first().fill("/second");
    await setup.locator("textarea").fill("Ask first");
    await answer({ group: { id: "club", cwd: "/first", bulletin: "Ask", setupCompletedAt: 2, memberIds: ["blue"], defaultResponder: { kind: "everyone" } } });
    await setup.waitFor({ state: "detached" });
    await open("group");
    expect([await page.getByLabel("Folder", { exact: true }).inputValue(), await page.getByLabel("Group instructions", { exact: true }).inputValue()]).toEqual(["/second", "Ask first"]);
  });

  it("recovers a refused group rename after closing Details", async () => {
    await open("group");
    await page.getByLabel("Rename", { exact: true }).first().click();
    const input = page.locator("input[aria-label=Name]");
    await input.fill("Second group");
    await input.press("Enter");
    await written();
    await open("");
    await answer({ error: "refused" }, 400);
    await page.waitForFunction(() => window.state.error);
    await open("group");
    await page.getByLabel("Rename", { exact: true }).first().click();
    expect(await input.inputValue()).toBe("Second group");
  });

  it("keeps edits to the name of a guest link", async () => {
    await open("link");
    await page.locator("[data-guest-link-row]").click();
    const input = page.locator("[data-guest-link-name] input");
    await input.fill("club");
    await page.locator("[data-guest-create]").click();
    await written();
    await input.fill("club2");
    await answer({ on: true, open: false, name: "club", guests: [] });
    await settled();
    expect(await input.inputValue()).toBe("club2");
  });

  it("does not clear a newer sign-in code or write it to storage", async () => {
    await open("login");
    const input = page.locator("input[type=password]");
    await input.fill("sample-first");
    await input.press("Enter");
    await written();
    await input.fill("sample-second");
    await answer({});
    await settled();
    expect(await input.inputValue()).toBe("sample-second");
    expect(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))).not.toContain("sample-second");
  });

  it.each([true, false])("loads the other tab's quote with its words when reopening, prior quote %s", async (prior) => {
    await open("box");
    if (prior) {
      await page.locator("#quote").click();
      await box.fill("Earlier");
    }
    await open("");
    await box.waitFor({ state: "detached" });
    const other = await context.newPage();
    await other.goto(page.url());
    await other.evaluate(() => sessionStorage.target = "21");
    await open("box", other);
    await other.locator("#quote").click();
    await other.locator("[data-orbit-composer]").fill("Answer");
    await open("box");
    expect(await box.inputValue()).toBe("Answer");
    await box.press("Enter");
    await written();
    expect(await page.evaluate(() => window.writes[0].body)).toMatchObject({ text: "Answer", replyToId: "row21" });
  });

  it("keeps a later name when a profile without an email finishes saving", async () => {
    await open("profile");
    const name = page.locator("#settings-profile-name");
    await name.fill("Harry");
    await page.getByRole("button", { name: "Save Name", exact: true }).click();
    await written();
    await open("");
    await name.waitFor({ state: "detached" });
    await open("profile");
    await name.fill("Harriet");
    await answer({ profile: { name: "Harry", email: "" } });
    await page.waitForFunction(() => window.state.config?.profile?.name === "Harry");
    await open("");
    await name.waitFor({ state: "detached" });
    await open("profile");
    expect(await name.inputValue()).toBe("Harriet");
  });

  it.each(["profile", "ownName"])("keeps a refused profile name after closing %s", async (view) => {
    const edit = async () => {
      await open(view);
      if (view === "ownName") await page.getByLabel("Change your name").click();
    };
    await edit();
    const name = page.locator("input:not([type=file])");
    await name.fill("April");
    if (view === "profile") await page.getByRole("button", { name: "Save Name", exact: true }).click();
    else await name.press("Enter");
    await written();
    await open("");
    await name.waitFor({ state: "detached" });
    await answer({ error: "refused" }, 400);
    await settled();
    await edit();
    expect(await name.inputValue()).toBe("April");
    expect(await page.getByRole("alert").allTextContents()).toContain("Could not save name.");
    await page.reload();
    await edit();
    expect(await name.inputValue()).toBe("April");
  });

  it("restores a refused chat title in the next rename", async () => {
    await open("title");
    await page.getByText("Blue", { exact: true }).dblclick();
    const input = page.locator("input");
    await input.fill("Ocean");
    await input.press("Enter");
    await written();
    await answer({ error: "refused" }, 400);
    await page.waitForFunction(() => window.state.error);
    await page.reload();
    await open("title");
    await page.getByText("Blue", { exact: true }).dblclick();
    expect(await input.inputValue()).toBe("Ocean");
  });

  it("does not attach or clear the other window's reply on Send", async () => {
    await open("box");
    await box.fill("My own line");
    const other = await context.newPage();
    await other.goto(page.url());
    await open("box", other);
    await other.locator("#quote").click();
    await other.locator("[data-orbit-composer]").fill("A different line");
    await box.press("Enter");
    await written();
    expect.soft(await page.evaluate(() => window.writes[0].body.replyToId)).toBeUndefined();
    await answer({ ok: true, queued: true });
    await settled();
    await other.reload();
    await open("box", other);
    expect(await other.locator("[data-orbit-composer]").inputValue()).toBe("A different line");
    await other.locator("[data-orbit-composer]").press("Enter");
    await written(0, other);
    expect(await other.evaluate(() => window.writes[0].body)).toMatchObject({ text: "A different line", replyToId: "row19" });
  });

  it("keeps a restored quote after a refused send", async () => {
    await open("box");
    await page.locator("#quote").click();
    await box.fill("Keep the quote");
    await page.evaluate(() => sessionStorage.setItem("short", "yes"));
    await page.reload();
    await open("box");
    await box.press("Enter");
    await written();
    await answer({ error: "refused" }, 400);
    await page.waitForFunction(() => window.saved() === "Keep the quote");
    await box.press("Enter");
    await written(1);
    expect(await page.evaluate(() => window.writes[1].body.replyToId)).toBe("row19");
  });

  it("uses the newest words when returning to a chat during a storage failure", async () => {
    await open("box");
    await box.fill("Plan");
    await page.evaluate(() => {
      const save = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (key === "omb-drafts") throw new DOMException("Full", "QuotaExceededError");
        save.call(this, key, value);
      };
      window.restore = () => { Storage.prototype.setItem = save; };
    });
    await box.fill("Plan the launch");
    await open("");
    await box.waitFor({ state: "detached" });
    await open("box");
    await box.press("End");
    await box.press("!");
    await page.evaluate(() => { window.restore(); window.saveLate(); });
    expect(await saved()).toBe("Plan the launch!");
  });
});
