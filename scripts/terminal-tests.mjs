import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export function terminalGroups(command) {
  const [node, test, requireFlag, ...files] = command.split(/\s+/);
  if (node !== "node" || test !== "--test" || requireFlag !== "--require=./scripts/node-test-windows.cjs" || files.some(file => !/^electron\/[\w-]+\.node-test\.mjs$/.test(file))) {
    throw new Error("Update terminalGroups to match test:terminal in package.json");
  }
  const groups = { cleanup: [], sessions: [], terminal: [] };
  for (const file of files) {
    if (file === "electron/pane-cleanup.node-test.mjs") groups.cleanup.push(file);
    else if (file === "electron/worker-session.node-test.mjs") groups.sessions.push(file);
    else groups.terminal.push(file);
  }
  return groups;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const { scripts } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const files = terminalGroups(scripts["test:terminal"])[process.argv[2]];
  if (!files?.length) throw new Error("Empty terminal group. Check the node-tests matrix and test:terminal.");
  console.log(files.join("\n"));
}
