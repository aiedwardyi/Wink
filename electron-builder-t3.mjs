import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { afterPack, stageDesktop } from "./scripts/preview-package.mjs";

const normal = parse(readFileSync(new URL("./electron-builder.yml", import.meta.url), "utf8"));
const productName = "Wink Preview";
const appId = "com.orbit.agentdesk.preview";
const stage = "dist-native/preview";

// Only reuse the file lists. In particular, inherit neither the orbit: protocol
// nor the release feed. An empty publish list can trigger GitHub auto-detection.
export default {
  appId,
  productName,
  copyright: "Copyright © Wink",
  extraMetadata: {
    name: "wink-preview",
    productName,
    desktopName: appId + ".desktop",
    author: { name: "Wink", email: null },
    repository: null,
    homepage: null,
  },
  publish: null,
  directories: { buildResources: "build", output: "dist-t3" },
  asar: true,
  npmRebuild: false,
  compression: "normal",
  files: [
    ...normal.files,
    "!electron/main.mjs",
    "!electron/desktop-notify.mjs",
    "!electron/preload.cjs",
    "!electron/vendor/electron-updater.cjs",
    { from: stage, to: "electron", filter: ["*.mjs", "*.cjs"] },
  ],
  extraResources: [
    ...normal.extraResources,
    ...normal.win.extraResources,
    { from: "server/t3/provider.cjs", to: "server/provider.cjs" },
    // The x64 prebuild is already present. Never rebuild in a shared pnpm tree.
    { from: "node_modules/node-pty/prebuilds/win32-x64", to: "terminal/node-pty/build/Release",
      filter: ["*.node", "*.dll", "*.exe"] },
  ],
  beforePack: () => stageDesktop(stage, appId, productName),
  afterPack,
  win: {
    target: [{ target: "nsis", arch: ["x64"] }],
    icon: normal.win.icon,
    executableName: productName,
    publish: null,
  },
  nsis: {
    oneClick: false,
    perMachine: false,
    allowElevation: false,
    allowToChangeInstallationDirectory: true,
    runAfterFinish: false,
    shortcutName: productName,
    uninstallDisplayName: productName,
    installerLanguages: ["en_US"],
    differentialPackage: false,
    artifactName: "Wink-Preview-Setup-${version}.${ext}",
  },
};
