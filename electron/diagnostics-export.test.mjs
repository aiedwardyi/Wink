import fs, { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { afterEach, expect, it, vi } from "vitest";

import { writeReportFile } from "./error-reports.mjs";

let dir;
const chosen = () => join(dir = fs.mkdtempSync(join(tmpdir(), "wink-export-")), "chosen.txt");

afterEach(() => {
  vi.restoreAllMocks();
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

function exportRoute(result, platform = "win32") {
  const main = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
  const start = main.indexOf('ipcMain.handle("desktop:export-diagnostics",');
  const end = main.indexOf("// Bots hand users files", start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  const save = vi.fn(writeReportFile);
  const showSaveDialog = vi.fn(async () => result);
  const handle = vi.fn();
  runInNewContext(main.slice(start, end), {
    ipcMain: { handle },
    BrowserWindow: { fromWebContents: () => undefined },
    gatherDiagnostics: async () => "redacted report",
    dialog: { showSaveDialog },
    nativeText: () => "Export diagnostics",
    diagnosticsFileName: () => "wink-diagnostics.txt",
    process: { platform },
    writeReportFile: save,
    fs,
  });
  expect(handle.mock.calls[0][0]).toBe("desktop:export-diagnostics");
  return { run: () => handle.mock.calls[0][1]({ sender: {} }), save, showSaveDialog };
}

it("keeps the preload diagnostics bridge connected to its IPC route", () => {
  const preload = readFileSync(new URL("./preload.cjs", import.meta.url), "utf8");
  expect(preload).toContain('exportDiagnostics: () => invoke("desktop:export-diagnostics")');
});

it("exports the redacted report to the chosen file", async () => {
  const filePath = chosen();
  const route = exportRoute({ canceled: false, filePath });
  expect(await route.run()).toBe(filePath);
  expect(fs.readFileSync(filePath, "utf8")).toBe("redacted report");
});

it.each(["win32", "linux"])("keeps the previous file on %s when the disk fills", async (platform) => {
  const filePath = chosen();
  fs.writeFileSync(filePath, "previous");
  const route = exportRoute({ canceled: false, filePath }, platform);
  const write = fs.writeFileSync;
  vi.spyOn(fs, "writeFileSync").mockImplementationOnce((target, _data, options) => {
    write(target, "partial", options);
    throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
  });
  await expect(route.run()).rejects.toThrow("disk full");
  expect(fs.readFileSync(filePath, "utf8")).toBe("previous");
  expect(fs.readdirSync(dir)).toEqual(["chosen.txt"]);
});

it("does not write a cancelled export", async () => {
  const route = exportRoute({ canceled: true });
  expect(await route.run()).toBeNull();
  expect(route.save).not.toHaveBeenCalled();
});

it("keeps private permissions and refuses symlinks on Unix", async () => {
  const filePath = chosen();
  const route = exportRoute({ canceled: false, filePath }, "linux");
  const open = vi.spyOn(fs, "openSync");
  const error = Object.assign(new Error("link"), { code: "ELOOP" });
  open.mockImplementationOnce(() => { throw error; });
  await expect(route.run()).rejects.toThrow(error);
  expect(open).toHaveBeenCalledWith(filePath, fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW);
  expect(route.save).not.toHaveBeenCalled();
  expect(await route.run()).toBe(filePath);
  if (process.platform !== "win32") expect(fs.statSync(filePath).mode & 0o777).toBe(0o600);
});
