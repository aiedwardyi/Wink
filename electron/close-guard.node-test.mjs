import assert from "node:assert/strict";
import test, { mock } from "node:test";

import { closePrompt, createCloseGuard } from "./close-guard.mjs";

function fixture({ workers = 0, bot = false, unsaved = false, answer = true, platform = "win32" } = {}) {
  const state = { workers, bot, unsaved, answer, prompts: [], closes: 0, prevented: 0, release: null, order: [], quits: 0 };
  const guard = createCloseGuard({
    platform,
    workerCount: () => state.workers,
    botBusy: () => state.bot,
    unsaved: () => state.unsaved,
    reveal: () => state.order.push("reveal"),
    confirm: (prompt) => {
      state.order.push("confirm");
      state.prompts.push(prompt);
      if (state.hold) return new Promise((resolve) => (state.release = resolve));
      return Promise.resolve(state.answer);
    },
    confirmNow: (prompt) => {
      state.order.push("confirmNow");
      state.prompts.push(prompt);
      return state.answer;
    },
  });
  const event = () => ({ preventDefault: () => state.prevented++ });
  const close = () => guard.handleClose(event(), () => {
    state.closes++;
    void guard.handleClose(event(), () => {});
  });
  // File > Exit, Cmd+Q, the tray or an update restart: app.quit() emits before-quit, and a quit the guard lets go emits it again
  const quit = () => {
    const held = guard.holdQuit(event(), () => {
      state.quits++;
      guard.holdQuit(event(), () => {});
    }, () => state.kept = (state.kept ?? 0) + 1);
    return new Promise((resolve) => setImmediate(() => resolve(held)));
  };
  return { guard, state, close, quit };
}

test("nothing running closes with no dialog", async () => {
  const f = fixture();
  assert.equal(await f.close(), "close");
  assert.equal(f.state.prompts.length, 0);
  assert.equal(f.state.prevented, 0);
});

test("a live worker pane asks and holds the close", async () => {
  const f = fixture({ workers: 2, answer: false });
  assert.equal(await f.close(), "keep");
  assert.deepEqual(f.state.prompts, [{ key: "close.workerMany", vars: { count: 2 } }]);
  assert.equal(f.state.prevented, 1);
});

test("a busy bot asks", async () => {
  const f = fixture({ bot: true, answer: false });
  assert.equal(await f.close(), "keep");
  assert.deepEqual(f.state.prompts, [{ key: "close.bot" }]);
});

test("text only the window holds asks first", async () => {
  const f = fixture({ unsaved: true, workers: 2, answer: false });
  assert.equal(await f.close(), "keep");
  assert.deepEqual(f.state.prompts, [{ key: "close.unsaved" }]);
  f.state.unsaved = false;
  f.state.workers = 0;
  assert.equal(await f.close(), "close");
});

test("confirming an unsaved edit still warns about the work closing would stop", async () => {
  const f = fixture({ unsaved: true, workers: 1, bot: true });
  f.state.hold = true;
  const first = f.close();
  f.state.hold = false;
  f.state.answer = false;
  f.state.release(true);
  assert.equal(await first, "keep");
  assert.deepEqual(f.state.prompts, [{ key: "close.unsaved" }, { key: "close.both" }]);
  assert.equal(f.state.closes, 0);
  f.state.answer = true;
  f.state.bot = false;
  assert.equal(await f.close(), "close");
  assert.deepEqual(f.state.prompts.slice(2), [{ key: "close.unsaved" }, { key: "close.workerOne" }]);
  assert.equal(f.state.closes, 1);
});

test("Cancel keeps the window and asks again next time", async () => {
  const f = fixture({ workers: 1, answer: false });
  assert.equal(await f.close(), "keep");
  assert.equal(await f.close(), "keep");
  assert.equal(f.state.closes, 0);
  assert.equal(f.state.prompts.length, 2);
});

test("Close closes the window once, without a second dialog", async () => {
  const f = fixture({ workers: 1, answer: true });
  assert.equal(await f.close(), "close");
  assert.equal(f.state.closes, 1);
  assert.equal(f.state.prompts.length, 1);
});

test("a second close while the dialog is open does nothing", async () => {
  const f = fixture({ bot: true });
  f.state.hold = true;
  const first = f.close();
  assert.equal(await f.close(), "ignored");
  assert.equal(f.state.prompts.length, 1);
  assert.equal(f.state.prevented, 2);
  f.state.release(false);
  assert.equal(await first, "keep");
  assert.equal(f.state.prompts.length, 1);
});

for (const path of ["update install", "start fresh", "signal quit", "shutdown or sign-out"]) {
  test(`${path} never asks`, async () => {
    const f = fixture({ workers: 3, bot: true });
    f.guard.leave();
    assert.equal(await f.close(), "close");
    assert.equal(f.state.prompts.length, 0);
    assert.equal(f.state.prevented, 0);
  });
}

test("a cancelled shutdown re-arms the prompt, a real one stays off", async (t) => {
  t.after(() => mock.timers.reset());
  mock.timers.enable({ apis: ["setTimeout"] });
  const cancelled = fixture({ workers: 1, answer: false });
  cancelled.guard.leaveBriefly();
  assert.equal(await cancelled.close(), "close");
  assert.equal(cancelled.state.prompts.length, 0);
  mock.timers.tick(60_000);
  assert.equal(await cancelled.close(), "keep");
  assert.equal(cancelled.state.prompts.length, 1);

  const real = fixture({ workers: 1 });
  real.guard.leaveBriefly();
  real.guard.leave();
  mock.timers.tick(60_000);
  assert.equal(await real.close(), "close");
  assert.equal(real.state.prompts.length, 0);
});

test("a brief leave never undoes a permanent one", async (t) => {
  t.after(() => mock.timers.reset());
  mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture({ workers: 1 });
  f.guard.leave();
  f.guard.leaveBriefly();
  mock.timers.tick(60_000);
  assert.equal(await f.close(), "close");
  assert.equal(f.state.prompts.length, 0);
});

test("the window is brought forward before the dialog opens", async () => {
  const f = fixture({ workers: 1, answer: false });
  await f.close();
  assert.deepEqual(f.state.order, ["reveal", "confirm"]);
});

test("nothing is revealed when no dialog is needed", async () => {
  const f = fixture();
  await f.close();
  assert.deepEqual(f.state.order, []);
});

test("macOS never asks about work because closing the window does not quit", async () => {
  const f = fixture({ workers: 3, bot: true, platform: "darwin" });
  assert.equal(await f.close(), "close");
  assert.equal(f.state.prompts.length, 0);
});

test("macOS asks before closing on text only the window holds", async () => {
  const f = fixture({ workers: 3, bot: true, unsaved: true, answer: false, platform: "darwin" });
  assert.equal(await f.close(), "keep");
  assert.deepEqual(f.state.prompts, [{ key: "close.unsaved" }]);
  assert.equal(f.state.prevented, 1);
});

test("prompt copy keys follow what is running", () => {
  assert.equal(closePrompt({ workers: 0, botBusy: false }), null);
  assert.deepEqual(closePrompt({ workers: 1, botBusy: false }), { key: "close.workerOne" });
  assert.deepEqual(closePrompt({ workers: 4, botBusy: false }), { key: "close.workerMany", vars: { count: 4 } });
  assert.deepEqual(closePrompt({ workers: 0, botBusy: true }), { key: "close.bot" });
  assert.deepEqual(closePrompt({ workers: 1, botBusy: true }), { key: "close.both" });
});

test("Reload with typed text asks, and Cancel keeps the page", () => {
  const f = fixture({ unsaved: true, answer: false });
  assert.equal(f.guard.allowUnload(false), false);
  assert.deepEqual(f.state.prompts, [{ key: "close.unsaved", title: "reload.title", button: "reload.confirm" }]);
  assert.deepEqual(f.state.order, ["reveal", "confirmNow"]);
  f.state.answer = true;
  assert.equal(f.guard.allowUnload(false), true);
  assert.equal(f.state.prompts.length, 2);
});

test("a close the prompt already confirmed unloads the page without a second dialog", async () => {
  const f = fixture({ unsaved: true });
  assert.equal(await f.close(), "close");
  assert.equal(f.guard.allowUnload(true), true);
  assert.deepEqual(f.state.prompts, [{ key: "close.unsaved" }]);
});

test("a quit already decided, or a shutdown, unloads the page without asking", () => {
  const leaving = fixture({ unsaved: true });
  leaving.guard.leave();
  assert.equal(leaving.guard.allowUnload(false), true);
  const shutdown = fixture({ unsaved: true });
  shutdown.guard.leaveBriefly();
  assert.equal(shutdown.guard.allowUnload(false), true);
  assert.equal(leaving.state.prompts.length + shutdown.state.prompts.length, 0);
});

test("File > Exit with typed text asks before anything shuts down, and Cancel keeps the app", async () => {
  const f = fixture({ unsaved: true, workers: 2, answer: false });
  assert.equal(await f.quit(), true);
  assert.deepEqual(f.state.prompts, [{ key: "close.unsaved" }]);
  assert.equal(f.state.prevented, 1);
  assert.equal(f.state.quits, 0);
  // still not leaving: a later close of the window asks again
  assert.equal(await f.close(), "keep");
  assert.equal(f.state.prompts.length, 2);
});

test("Leave on File > Exit quits once, with no second dialog for the window or the page", async () => {
  const f = fixture({ unsaved: true, workers: 2 });
  assert.equal(await f.quit(), true);
  assert.equal(f.state.quits, 1);
  assert.equal(await f.close(), "close");
  assert.equal(f.guard.allowUnload(false), true);
  assert.equal(f.state.prompts.length, 1);
});

test("a second quit while the dialog is open asks nothing more", async () => {
  const f = fixture({ unsaved: true });
  f.state.hold = true;
  assert.equal(await f.quit(), true);
  assert.equal(await f.quit(), true);
  assert.equal(f.state.prompts.length, 1);
  f.state.release(true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.state.quits, 1);
});

for (const [path, setup] of [["nothing typed", () => {}], ["signal quit", (guard) => guard.leave()]]) {
  test(`a quit with ${path} asks nothing, even with workers running`, async () => {
    const f = fixture({ workers: 3, bot: true, unsaved: path !== "nothing typed" });
    setup(f.guard);
    assert.equal(await f.quit(), false);
    assert.equal(await f.close(), "close");
    assert.equal(f.guard.allowUnload(false), true);
    assert.equal(f.state.prompts.length, 0);
    assert.equal(f.state.prevented, 0);
  });
}

// Every way out of the window with a Code tab file holding typed text. Reload and force reload reach the guard through
// will-prevent-unload, the window's X through close, the quits through before-quit, Start Fresh before it queues the reset.
// The page raises will-prevent-unload only while it holds typed text (its beforeunload in file-drafts.ts).
const exits = {
  "Reload (Ctrl+R)": (f) => !f.state.unsaved || f.guard.allowUnload(false) ? "gone" : "kept",
  "force reload (Ctrl+Shift+R)": (f) => !f.state.unsaved || f.guard.allowUnload(false) ? "gone" : "kept",
  "window close": async (f) => (await f.close()) === "close" ? "gone" : "kept",
  "File > Exit or Cmd+Q": async (f) => (await f.quit()) && !f.state.quits ? "kept" : "gone",
  "tray quit": async (f) => (await f.quit()) && !f.state.quits ? "kept" : "gone",
  "update restart": async (f) => (await f.quit()) && !f.state.quits ? "kept" : "gone",
  "Start Fresh": async (f) => (await f.guard.confirmQuit()) ? "gone" : "kept",
};

for (const [path, leave] of Object.entries(exits)) {
  test(`${path} with typed text asks, and Cancel keeps the text`, async () => {
    const f = fixture({ unsaved: true, answer: false });
    assert.equal(await leave(f), "kept");
    assert.equal(f.state.prompts.length, 1);
    assert.equal(f.state.prompts[0].key, "close.unsaved");
    // still holding the text: the next try asks again
    assert.equal(await leave(f), "kept");
    assert.equal(f.state.prompts.length, 2);
  });

  test(`${path} with nothing typed goes without asking`, async () => {
    const f = fixture();
    assert.equal(await leave(f), "gone");
    assert.equal(f.state.prompts.length, 0);
  });
}

test("Cancel on an update restart hands the update back, Leave never does", async () => {
  const kept = fixture({ unsaved: true, answer: false });
  assert.equal(await kept.quit(), true);
  assert.equal(kept.state.kept, 1);
  const left = fixture({ unsaved: true });
  assert.equal(await left.quit(), true);
  assert.equal(left.state.quits, 1);
  assert.equal(left.state.kept, undefined);
  const clean = fixture();
  assert.equal(await clean.quit(), false);
  assert.equal(clean.state.kept, undefined);
});

test("Start Fresh asks before it queues the reset, and a quit it goes on with asks nothing more", async () => {
  const f = fixture({ unsaved: true, workers: 2 });
  f.state.hold = true;
  const first = f.guard.confirmQuit();
  // a second click while the dialog is open asks nothing more and queues nothing
  assert.equal(await f.guard.confirmQuit(), false);
  assert.deepEqual(f.state.order, ["reveal", "confirm"]);
  f.state.release(true);
  assert.equal(await first, true);
  // main queues the reset, then leaves and quits
  f.guard.leave();
  assert.equal(await f.quit(), false);
  assert.equal(await f.close(), "close");
  assert.equal(f.guard.allowUnload(false), true);
  assert.equal(f.state.prompts.length, 1);
});
