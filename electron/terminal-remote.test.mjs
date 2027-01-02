import { expect, it } from "vitest";

import { accountLaunch } from "../server/account-policy.ts";
import { keptAccountLaunch } from "./terminal-remote.mjs";

it.skipIf(process.platform !== "win32").each([["claude", "claudeAgent"], ["codex", "codex"]])("a %s pane on another PC starts like one opened there", (engine, driver) => {
  const home = "C:\\Users\\Jo's\\.orbit\\accounts\\acct_1";
  expect(keptAccountLaunch(engine, home)).toEqual(accountLaunch({ id: "acct_1", of: engine, generation: 1, home }, driver, [], {}, true));
});
