import { existsSync, mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { removeHalf } from "./provider-updates.ts";
import { testHome } from "./testing/test-home.ts";

const HOUR = 3_600_000;
const HALF = Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0, 0]), ANSWERS = "#!/usr/bin/env node\nconsole.log('1.2.3');\n";
const program = () => join(testHome(), ".local", "bin", "agy");

// The maker's installer writes nothing while a file is there: a half program would keep it from ever being installed.
it.each<[string, { content: string | Buffer; made: number; platform: NodeJS.Platform; stays: boolean }]>([
  ["takes away the half program a stopped install left", { content: HALF, made: 0, platform: "darwin", stays: false }],
  ["takes it away on Linux too", { content: HALF, made: 0, platform: "linux", stays: false }],
  ["keeps a program that answers", { content: ANSWERS, made: 0, platform: "darwin", stays: true }],
  ["keeps a file from before this install", { content: HALF, made: -2 * HOUR, platform: "darwin", stays: true }],
  ["keeps every file on Windows, where the installer goes elsewhere", { content: HALF, made: 0, platform: "win32", stays: true }],
])("%s", async (_, { content, made, platform, stays }) => {
  mkdirSync(dirname(program()), { recursive: true });
  writeFileSync(program(), content, { mode: 0o755 });
  const now = Date.now(), at = new Date(now + made);
  utimesSync(program(), at, at);
  await removeHalf("antigravityAgent", { id: "a", at: now - HOUR }, platform);
  expect(existsSync(program())).toBe(stays);
}, 30_000);

it("takes nothing after an install that ended", async () => {
  mkdirSync(dirname(program()), { recursive: true });
  writeFileSync(program(), HALF);
  await removeHalf("antigravityAgent", { id: "a", at: Date.now() - HOUR, ended: true }, "darwin");
  expect(existsSync(program())).toBe(true);
});
