import { copyFile, cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { name, verify } from "../lab/t3/runtime/release.mjs";
import validatePackage from "./after-pack.mjs";

const release = resolve(import.meta.dirname, "../../t3-join-1214/.omb-scratch", name);
const digest = "52c0821f746e3711fad704f3f0233b7600aca0fa8d1f8018661f9c34bec682e8";

// Keep the shipping desktop sources untouched. Fail the preview build if a
// required substitution stops matching after a desktop change.
async function variant(stage, file, edits) {
  let source = await readFile(join("electron", file), "utf8");
  for (const [pattern, replacement] of edits) {
    const next = source.replaceAll(pattern, replacement);
    if (next === source) throw new Error(`Missing preview override in ${file}: ${pattern}`);
    source = next;
  }
  await writeFile(join(stage, file), source);
}

export async function stageDesktop(stage, appId, productName) {
  await verify(join(release, "t3.exe"), digest);
  await mkdir(stage, { recursive: true });
  await copyFile(join(import.meta.dirname, "preview-profile.mjs"), join(stage, "preview-profile.mjs"));
  await variant(stage, "desktop-notify.mjs", [['"com.orbit.agentdesk"', JSON.stringify(appId)]]);
  await variant(stage, "preload.cjs", [
    [/  updater: \{[\s\S]*?\n  \},/g, ""],
    // Fill in, before the page reads them, the look choices the regular app saved.
    ['const { contextBridge, ipcRenderer, webFrame, webUtils } = require("electron");', `$&
if (location.hostname === "127.0.0.1") {
  for (const [key, value] of Object.entries(ipcRenderer.sendSync("preview:look"))) {
    if (localStorage.getItem(key) === null) localStorage.setItem(key, value);
  }
}
`],
  ]);
  await variant(stage, "main.mjs", [
    // The hidden verification bootstrap resets the environment and the paths.
    ["let SERVER_PORT = 8799;", `
process.env.WINK_T3 = "1";
process.env.WINK_PREVIEW = "1";
process.env.OMB_USER_DATA = app.getPath("userData");
process.env.OMB_DATA_DIR = path.join(app.getPath("userData"), "data");
process.env.T3CODE_HOME = path.join(process.env.OMB_DATA_DIR, "t3");
process.env.ORBIT_REMOTE_AUTO = "0";
if (process.env.OMB_SMOKE_TEST === "1") {
  const { guardVerifyProbeWindow } = await import("./verify-probe-bootstrap.mjs");
  app.on("browser-window-created", (_event, window) => guardVerifyProbeWindow(window));
}
let SERVER_PORT = 38799;`],
    ["[8799, 18799, 28799]", "[38799, 48799, 58799]"],
    [/const BRAND = readBrandOverride\(.*\);/g, `const BRAND = { name: ${JSON.stringify(productName)}, iconPath: APP_ICON };`],
    ['app.getPath("home")', 'app.getPath("userData")'],
    // The cleanup worker creates worker-peak.json before app.whenReady().
    // Copy after the single-instance lock but before any worker can start.
    ['appendUpdateTrace(app, process, "lock won");', `appendUpdateTrace(app, process, "lock won");
let previewLook = {};
try {
  const { seedPreview } = await import("./preview-profile.mjs");
  previewLook = await seedPreview(process.env.USERPROFILE || os.homedir(), app.getPath("userData"));
} catch (error) {
  console.error("Preview profile copy failed", error.code);
  if (process.env.OMB_SMOKE_TEST !== "1") {
    dialog.showErrorBox("Wink Preview", "Could not copy your Wink data. Check disk space and folder permissions, then reopen Wink Preview.");
  }
  process.exit(1);
}
ipcMain.on("preview:look", (event) => {
  event.returnValue = previewLook;
});`],
    ['app.isPackaged ? "Wink" : "Wink-dev"', JSON.stringify(productName)],
    ["if (app.isPackaged && !verifyProbe) app.setAsDefaultProtocolClient(PACKAGE_INSTALL_SCHEME);", ""],
    ["app.isPackaged ? updaterBridge : undefined", "undefined"],
    ["if (!verifyProbe) registerUpdaterIpc();", ""],
    [/if \(!verifyProbe\) startUpdater\(win, .*;/g, ""],
  ]);
}

export async function afterPack(context) {
  await validatePackage(context);
  const resources = context.packager.getResourcesDir(context.appOutDir);
  // electron-builder's generic filters can drop nested native modules.
  const chat = join(resources, "chat");
  await mkdir(chat, { recursive: true });
  for (const dir of ["client", "node_modules", "resource-monitor"]) {
    await cp(join(release, dir), join(chat, dir), { recursive: true });
  }
  const binary = join(chat, "wink-chat.exe");
  await copyFile(join(release, "t3.exe"), binary);
  await verify(binary, digest);
  await copyFile(join(release, "LICENSE"), join(resources, "licenses", "T3-LICENSE.txt"));
  const ui = join(resources, "ui");
  const html = join(ui, "index.html");
  await writeFile(html, (await readFile(html, "utf8")).replace("<title>Wink</title>", "<title>Wink Preview</title>"));
  const manifest = join(ui, "manifest.json");
  const metadata = JSON.parse(await readFile(manifest, "utf8"));
  await writeFile(manifest, JSON.stringify({ ...metadata, name: "Wink Preview", short_name: "Wink Preview" }));
}
