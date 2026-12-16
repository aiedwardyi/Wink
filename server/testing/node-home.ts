// Node's test runner has no setup files. A test that loads the server's modules imports this before them.
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startTestRun } from "../../companion/src/test-profile.ts";

export const home = startTestRun(realpathSync.native(tmpdir()));
process.env.HOME = home;
process.env.USERPROFILE = home;
export const root = join(home, "data");
process.env.OMB_DATA_DIR = root;
