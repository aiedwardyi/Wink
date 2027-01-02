import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

import { createCloseGuard } from "./close-guard.mjs";
import { taskbarBusyIndicator } from "./desktop-notify.mjs";
import { en, ko, translate } from "./i18n.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const main = readFileSync(join(here, "main.mjs"), "utf8");

describe("main window asks before closing while work is running", () => {
  it("keeps the taskbar and close question active for private, group and joined work", async () => {
    const app = readFileSync(join(here, "../src/App.tsx"), "utf8");
    const expression = app.match(/const taskbarBusy = ([^;]+);/)[1];
    const busy = new Function("state", "joinedRooms", "return " + expression);
    const state = { bots: [{ busy: true }], groups: [{ working: true, busyBotId: "b" }] };
    const joined = [{ myBots: [{ working: false }] }];
    const guard = createCloseGuard({
      platform: "win32", workerCount: () => 0, botBusy: () => busy(state, joined),
      confirm: async prompt => { expect(prompt.key).toBe("close.bot"); return false; },
    });
    const check = async expected => {
      expect(taskbarBusyIndicator(busy(state, joined)).mode).toBe(expected ? "indeterminate" : "none");
      expect(await guard.handleClose({ preventDefault() {} })).toBe(expected ? "keep" : "close");
    };
    await check(true);
    state.bots[0].busy = false;
    await check(true);
    state.groups[0].working = false;
    await check(true);
    state.groups[0].busyBotId = null;
    await check(false);
    state.bots[0].busy = true;
    await check(true);
    joined[0].myBots[0].working = true;
    state.bots[0].busy = false;
    await check(true);
    joined[0].myBots[0].working = false;
    await check(false);
  });

  it("routes the main window close through the guard", () => {
    expect(main).toContain('import { createCloseGuard } from "./close-guard.mjs"');
    expect(main).toContain('win.on("close", (event) => {');
    expect(main).toContain("closeGuard.handleClose(event");
  });

  it("counts live worker panes and the last taskbar-busy value", () => {
    expect(main).toContain("workerCount: () => terminalHost.liveWorkerCount({ closing: true })");
    expect(main).toContain("botBusy: () => botBusy");
    const busy = main.slice(main.indexOf('ipcMain.on("desktop:taskbar-busy"'));
    expect(busy.indexOf("botBusy = value === true")).toBeLessThan(busy.indexOf('process.platform !== "win32"'));
  });

  it("restores and focuses the main window before the dialog", () => {
    const reveal = main.slice(main.indexOf("const closeGuard"), main.indexOf("async confirm("));
    expect(reveal).toContain("reveal() {");
    expect(reveal).toContain("mainWindow.isMinimized()");
    expect(reveal).toContain("mainWindow.restore()");
    expect(reveal).toContain("mainWindow.focus()");
  });

  it("puts a Mac window away whole: out of full screen first, and only the Dock brings it back", () => {
    const body = main.slice(main.indexOf("  putAway() {"), main.indexOf("async confirm("));
    const run = (fullScreen) => {
      const calls = [];
      const win = {
        isDestroyed: () => false, isFullScreen: () => fullScreen, hide: () => calls.push("hide"),
        once: (name, then) => { calls.push(name); win.left = then; }, setFullScreen: (on) => calls.push(`full ${on}`),
      };
      new Function("mainWindow", `return { ${body} }`)(win).putAway();
      win.left?.();
      return calls;
    };
    expect(run(false)).toEqual(["hide"]);
    expect(run(true)).toEqual(["leave-full-screen", "full false", "hide"]);
    const skin = main.slice(main.indexOf('ipcMain.handle("desktop:skin"'), main.indexOf('ipcMain.handle("desktop:model-picker-background"'));
    expect(skin).toContain('else if (process.platform !== "darwin" && !win.isVisible()) win.show();');
  });

  it("shows a put-away Mac window before it asks", () => {
    const reveal = main.slice(main.indexOf("  reveal() {"), main.indexOf("  putAway() {"));
    expect(reveal).toContain('if (process.platform === "darwin") mainWindow.show();');
    expect(reveal.indexOf("mainWindow.show()")).toBeLessThan(reveal.indexOf("mainWindow.focus()"));
  });

  it("shows a quiet native dialog that defaults to Cancel", () => {
    const confirm = main.slice(main.indexOf("const closeGuard"), main.indexOf("function createWindow()"));
    expect(confirm).toContain("dialog.showMessageBox(parent");
    expect(confirm).toContain('type: "none"');
    expect(confirm).toContain("defaultId: 1");
    expect(confirm).toContain("cancelId: 1");
  });

  it.each([true, false])("handles an update quit with a Windows work question already open = %s", async asking => {
    const answer = Promise.withResolvers();
    const guard = createCloseGuard({
      platform: "win32", workerCount: () => 1, botBusy: () => false, confirm: () => answer.promise,
    });
    const first = { preventDefault: vi.fn() };
    const closing = asking ? guard.handleClose(first, vi.fn()) : null;
    if (asking) expect(first.preventDefault).toHaveBeenCalledOnce();
    const listener = main.match(/^app\.on\("before-quit", \(e\) => \{[\s\S]*?^}\);/m)[0];
    const update = { preventDefault: vi.fn() };
    runInNewContext(listener, {
      app: { on: (_, invoke) => invoke(update), quit() {} }, closeGuard: guard,
      isUpdateInstallPending: () => true, startFreshRequested: false, signalQuitRequested: false,
    });
    answer.resolve(false);
    if (asking) expect(await closing).toBe("keep");
    expect(update.preventDefault).toHaveBeenCalledTimes(asking ? 1 : 0);
  });

  it("skips the dialog on every deliberate quit and on Windows session end", () => {
    expect(main).toContain("if (isUpdateInstallPending() || startFreshRequested || signalQuitRequested) closeGuard.leave();");
    expect(main).toContain("void closeGuard.handleQuit(e, () => app.quit());");
    expect(main).toContain('if (process.platform === "darwin") powerMonitor.on("shutdown", () => closeGuard.leaveBriefly());');
    expect(main).toContain('win.on("query-session-end", () => closeGuard.leaveBriefly())');
    expect(main).toContain('win.on("session-end", () => closeGuard.leave())');
    const guard = main.indexOf("closeGuard.handleQuit(e");
    expect(guard).toBeGreaterThan(0);
    expect(guard).toBeLessThan(main.indexOf("googleAccount.cancel()", main.indexOf('app.on("before-quit"')));
    expect(guard).toBeLessThan(main.indexOf("quitting = true;"));
  });

  it("titles every window question, or Windows shows the program's inner name", () => {
    const asks = readdirSync(new URL(".", import.meta.url)).filter((name) => /\.[mc]js$/.test(name) && !name.includes("test"))
      .flatMap((name) => readFileSync(new URL(name, import.meta.url), "utf8").split(/showMessageBox\((?=[^)]*\{)/).slice(1).map((ask) => [name, ask.slice(0, ask.indexOf("message:"))]));
    expect(asks.length).toBeGreaterThan(3);
    expect(asks.filter(([, ask]) => !/\btitle: /.test(ask)).map(([name]) => name)).toEqual([]);
  });

  it("has English and Korean copy for every prompt key", () => {
    for (const key of ["close.title", "close.confirm", "close.cancel", "close.workerOne", "close.workerMany", "close.bot", "close.both"]) {
      expect(en[key]).toBeTruthy();
      expect(ko[key]).toBeTruthy();
    }
    expect(translate("en", "close.workerMany", { count: 2 })).toBe("2 workers are still running. Closing Wink stops them.");
    expect(translate("ko", "close.workerMany", { count: 2 })).toContain("2명");
  });
});
