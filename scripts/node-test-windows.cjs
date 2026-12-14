const vitest = /[\\/](?:vitest|test-fragile)\.mjs$/.test(process.argv[1]);
const nodeTest = process.execArgv.includes("--test") && process.env.NODE_TEST_CONTEXT === undefined;

// Vite probes mapped drives before loading the config. Both runners capture spawn before test setup.
if (nodeTest || (vitest && process.platform === "win32")) {
  const { subscribe } = require("node:diagnostics_channel");
  const { resolve } = require("node:path");
  const preload = process.execArgv.find((arg) =>
    arg.startsWith("--require=") && resolve(arg.slice("--require=".length)) === __filename);

  subscribe("child_process", ({ process: child }) => {
    const spawn = child.spawn;
    child.spawn = function (options) {
      if (vitest) {
        options.windowsHide = true;
      } else if (options.file === process.execPath && options.env?.NODE_TEST_CONTEXT === "child-v8") {
        if (process.platform === "win32") options.windowsHide = true;
        // Keep the runner hook out of test files, their forks and their coverage.
        const index = options.args.indexOf(preload);
        if (index !== -1) options.args.splice(index, 1);
      }
      return spawn.call(this, options);
    };
  });
}
