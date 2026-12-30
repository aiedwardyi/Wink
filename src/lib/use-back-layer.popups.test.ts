import { globSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";

const POPUP = /(?<!\[)\brole="(?:menu|listbox|dialog)"|\baria-modal(?:="true"|=\{|\s|>)/;
const REGISTERS = /\buseBackLayer\(|\busePop\(|<ConfirmDialog\b|<QuickPicker\b/;
// App.tsx or Sidebar.tsx closes these; each goes once it calls useBackLayer itself.
const CLOSED_BY_OPENER = new Set([
  "CommandPalette", "CreateBotSheet", "GroupWizard", "InspectorPanel", "PickerStyleStrip", "SettingsPanel", "SidebarConversations", "TeamLibraryPanel",
]);
// First run has nothing to go back to; the licence is a native <dialog>, which the phone closes.
const NOTHING_BEHIND = new Set(["Onboarding", "ReadingVoice"]);

it("closes every popup with the phone's Back button", () => {
  const forgotten = globSync("src/components/**/*.tsx", { cwd: process.cwd() }).flatMap((path) => {
    const name = path.replaceAll("\\", "/").split("/").at(-1)!.replace(".tsx", "");
    if (name.includes(".test") || CLOSED_BY_OPENER.has(name) || NOTHING_BEHIND.has(name)) return [];
    const source = readFileSync(path, "utf8").split("\n").filter((line) => !/querySelector|closest\(|matches\(|const [A-Z_]+ = ['"`]/.test(line)).join("\n");
    return POPUP.test(source) && !REGISTERS.test(source) ? [name] : [];
  });
  expect(forgotten, "call useBackLayer(open, close) from @/lib/use-back-layer in these files").toEqual([]);
});
