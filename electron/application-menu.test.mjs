import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const main = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "main.mjs"), "utf8");
const ready = main.split("app.whenReady().then(async () => {")[1];

function applicationMenu(platform) {
  let installed;
  const window = [];
  class MenuItem {
    constructor(options) { Object.assign(this, options); }
  }
  const Menu = {
    buildFromTemplate: items => ({ items: items.map(item => item.role === "windowMenu" ? { ...item, submenu: { append: entry => window.push(entry) } } : item) }),
    setApplicationMenu: menu => { installed = menu.items.map(item => item.role); },
  };
  const setup = ready.slice(0, ready.indexOf("keepAwake.setOnBattery"));
  new Function("process", "Menu", "MenuItem", setup)({ platform }, Menu, MenuItem);
  return { installed, window };
}

it("sets the Mac menu before the first window and keeps the File and View shortcuts", () => {
  const { installed, window } = applicationMenu("darwin");
  expect(installed).toEqual(["appMenu", "editMenu", "windowMenu"]);
  expect(window.map(item => item.role)).toEqual(expect.arrayContaining(["close", "togglefullscreen", "resetZoom", "zoomIn", "zoomOut"]));
  for (const role of ["reload", "forceReload", "toggleDevTools"]) {
    const item = window.find(entry => entry.role === role);
    expect(item?.visible).toBe(false);
    expect(item.acceleratorWorksWhenHidden).not.toBe(false);
  }
});

it.each(["win32", "linux"])("leaves the application menu alone on %s", platform => {
  expect(applicationMenu(platform).installed).toBeUndefined();
});
