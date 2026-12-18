import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { expect, it } from "vitest";

const source = readFileSync(new URL("../.claude/skills/verify-wink/control-wink.mjs", import.meta.url), "utf8");
const systemVars = source.slice(source.indexOf("const SYSTEM_VARS = "), source.indexOf("const HELP = "));
const scratchEnv = source.slice(source.indexOf("function scratchEnv("), source.indexOf("function detached("));

it("passes the pane tag through the scratch environment allowlist", () => {
  const env = { SystemRoot: "C:\\Windows", UNLISTED_VAR: "keep out of scratch" };
  const scratch = runInNewContext(`${systemVars}${scratchEnv}\nscratchEnv`, { process: { env }, ROOT: "scratch", join });
  const extra = { OMB_PORT: "8970" };
  const untagged = scratch(extra);
  expect(untagged).not.toHaveProperty("ORBIT_PANE");
  expect(untagged).not.toHaveProperty("UNLISTED_VAR");

  env.ORBIT_PANE = "verify-pane";
  expect(scratch(extra)).toEqual({ ...untagged, ORBIT_PANE: "verify-pane" });
});
