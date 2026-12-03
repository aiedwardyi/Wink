import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { en, ko, translate } from "./i18n.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const main = readFileSync(join(here, "main.mjs"), "utf8");

describe("main window asks before closing while work is running", () => {
  it("routes the main window close through the guard", () => {
    expect(main).toContain('import { createCloseGuard } from "./close-guard.mjs"');
    expect(main).toContain('win.on("close", (event) => {');
    expect(main).toContain("closeGuard.handleClose(event");
  });

  it("counts live worker panes and the last taskbar-busy value", () => {
    expect(main).toContain("workerCount: () => terminalHost.liveWorkerCount({ closing: true })");
    expect(main).toContain("botBusy: () => botBusy");
    expect(main).toContain("unsaved: () => unsaved");
    expect(main).toContain('ipcMain.on("desktop:unsaved"');
    const busy = main.slice(main.indexOf('ipcMain.on("desktop:taskbar-busy"'));
    expect(busy.indexOf("botBusy = value === true")).toBeLessThan(busy.indexOf('process.platform !== "win32"'));
  });

  it("forgets the unsaved flag when the window loads a new page or closes", () => {
    for (const from of ['win.webContents.on("did-navigate"', 'win.once("closed"']) {
      const reset = main.slice(main.indexOf(from));
      expect(reset.slice(0, reset.indexOf("});"))).toContain("unsaved = false");
    }
  });

  it("asks before Reload drops typed text, and lets a close the prompt confirmed unload", () => {
    const unload = main.slice(main.indexOf('win.webContents.on("will-prevent-unload", (event) => {'));
    expect(unload.slice(0, unload.indexOf("});"))).toContain("if (closeGuard.allowUnload(closeConfirmed)) event.preventDefault();");
    const close = main.slice(main.indexOf('win.on("close", (event) => {'));
    const confirmed = close.slice(0, close.indexOf("});"));
    expect(confirmed.indexOf("closeConfirmed = true")).toBeLessThan(confirmed.indexOf("win.close()"));
  });

  it("restores and focuses the main window before the dialog", () => {
    const reveal = main.slice(main.indexOf("const closeGuard"), main.indexOf("async confirm("));
    expect(reveal).toContain("reveal() {");
    expect(reveal).toContain("mainWindow.isMinimized()");
    expect(reveal).toContain("mainWindow.restore()");
    expect(reveal).toContain("mainWindow.focus()");
  });

  it("shows a quiet native dialog that defaults to Cancel", () => {
    const confirm = main.slice(main.indexOf("const closeGuard"), main.indexOf("function createWindow()"));
    expect(confirm).toContain("dialog.showMessageBox(...closeDialog(prompt))");
    expect(confirm).toContain("dialog.showMessageBoxSync(...closeDialog(prompt))");
    expect(confirm).toContain('type: "none"');
    expect(confirm).toContain("defaultId: 1");
    expect(confirm).toContain("cancelId: 1");
  });

  it("asks about typed text on File > Exit, Cmd+Q and the tray before anything shuts down", () => {
    expect(main.match(/app\.on\("before-quit"/g)).toHaveLength(1);
    const quit = main.slice(main.indexOf('app.on("before-quit", (e) => {'));
    const ask = quit.indexOf("if (closeGuard.holdQuit(e, () => app.quit())) return;");
    expect(ask).toBeGreaterThan(-1);
    for (const later of ["googleAccount.cancel()", "quitting = true", "e.preventDefault()", "hideWindowsForQuit(", "terminalHost.dispose()"]) {
      expect(ask).toBeLessThan(quit.indexOf(later));
    }
  });

  it("never asks on a signal quit or Windows session end", () => {
    const signal = main.slice(main.indexOf("const requestSignalQuit"));
    expect(signal.indexOf("closeGuard.leave()")).toBeGreaterThan(-1);
    expect(signal.indexOf("closeGuard.leave()")).toBeLessThan(signal.indexOf("app.quit()"));
    expect(main).toContain('win.on("query-session-end", () => closeGuard.leaveBriefly())');
    expect(main).toContain('win.on("session-end", () => closeGuard.leave())');
  });

  it("has English and Korean copy for every prompt key", () => {
    for (const key of ["close.title", "close.confirm", "close.cancel", "close.workerOne", "close.workerMany", "close.bot", "close.both", "close.unsaved"]) {
      expect(en[key]).toBeTruthy();
      expect(ko[key]).toBeTruthy();
    }
    expect(translate("en", "close.workerMany", { count: 2 })).toBe("2 workers are still running. Closing Wink stops them.");
    expect(translate("ko", "close.workerMany", { count: 2 })).toContain("2명");
  });
});
