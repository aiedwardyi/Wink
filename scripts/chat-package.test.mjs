import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { testHome } from "../server/testing/test-home.ts";
import { join } from "node:path";
import { expect, it } from "vitest";
import { parse } from "yaml";
import { chatHtml, chatRuntime } from "../server/t3/platform.ts";
import { packageChat } from "./prepare-chat.mjs";

const read = file => readFileSync(new URL("../" + file, import.meta.url), "utf8");
const pkg = JSON.parse(read("package.json"));
const builder = parse(read("electron-builder.yml"));

it("resolves the development launcher's local imports without starting the desktop", () => {
  const entry = new URL("./dev.mjs", import.meta.url);
  const imports = readFileSync(entry, "utf8").matchAll(/^import\s+(?:[^;]*?\s+from\s+)?["'](\.[^"']+)["']/gm);
  const paths = Array.from(imports, match => match[1]);
  expect(paths).toContain("../electron/local-api-auth.mjs");
  expect(paths.filter(path => !existsSync(new URL(path, entry)))).toEqual([]);
});

it("enables only chat servers published in the pinned release's SHA256SUMS", () => {
  const sums = read("lab/t3/runtime/SHA256SUMS").split(/\r?\n/);
  expect(pkg.dependencies.t3).toBe("0.1.16");
  for (const [platform, arch] of [["darwin", "x64"], ["darwin", "arm64"], ["win32", "x64"]]) {
    const runtime = chatRuntime(platform, arch);
    if (runtime) expect(sums).toContain(`${runtime.digest}  t3-${pkg.dependencies.t3}-${runtime.target}.${runtime.extension}`);
  }
  expect(chatRuntime("linux", "x64")).toBeUndefined();
  expect(chatRuntime("win32", "arm64")).toBeUndefined();
});

it("packages the current chat for Intel even when Vite ran on Apple silicon", async () => {
  const input = read("index.html");
  const html = chatHtml(input, "darwin", "arm64");
  expect(html).toContain('data-wink-chat="new"');
  expect(chatHtml(input, "win32", "x64")).toBe(html);
  expect(chatRuntime("darwin", "x64")).toBeUndefined();
  const root = join(testHome(), "resources");
  mkdirSync(join(root, "ui"), { recursive: true });
  const index = join(root, "ui/index.html");
  writeFileSync(index, html);
  await packageChat(root, "darwin", "x64");
  expect(readFileSync(index, "utf8")).toBe(input);
  expect(readdirSync(root)).toEqual(["ui"]);
});

it("keeps the regular desktop identity, protocol, updater and feed", () => {
  expect(builder).toMatchObject({ productName: "Wink", appId: "com.orbit.agentdesk",
    protocols: [{ schemes: ["orbit"] }], publish: [{ provider: "github", owner: "aiedwardyi", repo: "orbit-releases" }] });
  const main = read("electron/main.mjs");
  expect(main).toContain("if (!verifyProbe) registerUpdaterIpc();");
  expect(main).toContain("if (!verifyProbe) startUpdater(win,");
  expect(main).not.toMatch(/WINK_PREVIEW|seedPreview/);
  for (const script of ["build", "package:prepare", "package:win", "package:mac"]) {
    expect(pkg.scripts[script]).not.toMatch(/WINK_PREVIEW|electron-builder-t3/);
  }
});
