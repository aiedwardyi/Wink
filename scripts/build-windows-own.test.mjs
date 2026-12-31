import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { validateOwnFiles } from "./after-pack.mjs";
import { checkOwnFiles, OWN_FILES } from "./build-windows-own.mjs";

const root = path.join(import.meta.dirname, "..");
const patch = fs.readdirSync(path.join(root, "patches")).find((name) => name.startsWith("node-pty@"));
const bases = [];

function copy() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "windows-own-"));
  bases.push(base);
  for (const file of ["build/windows-own", "patches", "pnpm-lock.yaml", ...["give-way", "point-ask", "point-area", "point-picture"].map((name) => `electron/resources/${name}.cs`)]) {
    fs.cpSync(path.join(root, file), path.join(base, file), { recursive: true });
  }
  return base;
}

function change(base, file, turn) {
  const full = path.join(base, file);
  const before = fs.readFileSync(full, "utf8");
  const after = turn(before);
  expect(after).not.toBe(before);
  fs.writeFileSync(full, after);
}

afterEach(() => { for (const base of bases.splice(0)) fs.rmSync(base, { recursive: true, force: true }); });

describe("the Windows program files Wink builds once and keeps", () => {
  it("belong to the sources as they stand", () => checkOwnFiles());

  it.each([
    ["conpty.node", `patches/${patch}`, (text) => text.replace("std::mutex", "std::recursive_mutex")],
    ["conpty.node", "pnpm-lock.yaml", (text) => text.replace(/^( {2}node-pty@)[^(:]+(:\r?\n {4}resolution)/m, "$19.9.9$2")],
    ["give-way.dll", "electron/resources/give-way.cs", (text) => text.replace("0x4000", "0x40")],
    ["point-ask.exe", "electron/resources/point-ask.cs", (text) => text + "// changed\n"],
    ["point-ask.exe", "electron/resources/point-area.cs", (text) => text + "// changed\n"],
    ["point-ask.exe", "electron/resources/point-picture.cs", (text) => text + "// changed\n"],
  ])("%s asks for its build after a change in %s", (name, file, turn) => {
    const base = copy();
    change(base, file, turn);
    expect(() => checkOwnFiles(base)).toThrow(new RegExp(`^${name}: .*pnpm build:windows-own$`));
  });

  it("stay the same when a checkout only turns the line ends", () => {
    const base = copy();
    for (const file of [`patches/${patch}`, "electron/resources/give-way.cs"]) {
      const full = path.join(base, file);
      fs.writeFileSync(full, fs.readFileSync(full, "utf8").replace(/\r?\n/g, "\r\n"));
    }
    checkOwnFiles(base);
  });

  it("are not built again without a change in the source", () => {
    const base = copy();
    fs.appendFileSync(path.join(base, "build/windows-own/x64/give-way.dll"), "x");
    expect(() => checkOwnFiles(base)).toThrow("give-way.dll: not the file");
  });

  it("never go out in a package after their source changed", async () => {
    const base = copy();
    await validateOwnFiles(OWN_FILES, "win32", true, base);
    change(base, "electron/resources/give-way.cs", (text) => text + "// changed\n");
    await expect(validateOwnFiles(OWN_FILES, "win32", true, base)).rejects.toThrow(/^give-way\.dll: .*pnpm build:windows-own$/);
  });
});
