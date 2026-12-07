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
    const created = main.slice(main.indexOf("function createWindow()"));
    for (const from of ['win.webContents.on("did-navigate"', 'win.once("closed"']) {
      const reset = created.slice(created.indexOf(from));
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
    const ask = quit.indexOf("if (closeGuard.holdQuit(e, () => app.quit(), keepDownloadedUpdate)) return;");
    expect(ask).toBeGreaterThan(-1);
    for (const later of ["googleAccount.cancel()", "quitting = true", "e.preventDefault()", "hideWindowsForQuit(", "terminalHost.dispose()"]) {
      expect(ask).toBeLessThan(quit.indexOf(later));
    }
  });

  it("Cancel on an update restart puts the update back to downloaded, not installing", () => {
    expect(main).toMatch(/import \{[^}]*\bkeepDownloadedUpdate\b[^}]*\} from "\.\/updater\.mjs"/);
  });

  it("asks before Start Fresh queues the reset, and a Start Fresh that goes on asks nothing more", () => {
    const handler = main.slice(main.indexOf('ipcMain.handle("desktop:start-fresh", async (event) => {'));
    const body = handler.slice(0, handler.indexOf("\n});"));
    const ask = body.indexOf("if (!(await closeGuard.confirmQuit())) return false;");
    expect(ask).toBeGreaterThan(-1);
    for (const later of ["requestStartFresh(", "startFreshRequested = true", "app.relaunch()", "app.quit()"]) expect(ask).toBeLessThan(body.indexOf(later));
    expect(body.indexOf("requestStartFresh(")).toBeLessThan(body.indexOf("closeGuard.leave()"));
    expect(body.indexOf("closeGuard.leave()")).toBeLessThan(body.indexOf("app.quit()"));
  });

  it("names Reload on the Reload prompt", () => {
    const dialog = main.slice(main.indexOf("function closeDialog("));
    expect(dialog).toContain('function closeDialog({ key, vars, title = "close.title", button = "close.confirm" })');
    expect(dialog).toContain("message: nativeText(title)");
    expect(dialog).toContain("buttons: [nativeText(button), nativeText(\"close.cancel\")]");
    expect(translate("en", "reload.title")).toBe("Reload Wink?");
    expect(translate("en", "reload.confirm")).toBe("Reload");
  });

  it("never asks on a signal quit or Windows session end", () => {
    const signal = main.slice(main.indexOf("const requestSignalQuit"));
    expect(signal.indexOf("closeGuard.leave()")).toBeGreaterThan(-1);
    expect(signal.indexOf("closeGuard.leave()")).toBeLessThan(signal.indexOf("app.quit()"));
    expect(main).toContain('win.on("query-session-end", () => closeGuard.leaveBriefly())');
    expect(main).toContain('win.on("session-end", () => closeGuard.leave())');
  });

  it("has English and Korean copy for every prompt key", () => {
    for (const key of ["close.title", "close.confirm", "close.cancel", "close.workerOne", "close.workerMany", "close.bot", "close.both", "close.unsaved", "reload.title", "reload.confirm"]) {
      expect(en[key]).toBeTruthy();
      expect(ko[key]).toBeTruthy();
    }
    expect(translate("en", "close.workerMany", { count: 2 })).toBe("2 workers are still running. Closing Wink stops them.");
    expect(translate("ko", "close.workerMany", { count: 2 })).toContain("2명");
  });
});
