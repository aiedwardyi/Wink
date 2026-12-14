const vitest = /[\\/](?:vitest|test-fragile)\.mjs$/.test(process.argv[1]);
const nodeTest = process.execArgv.includes("--test") && process.env.NODE_TEST_CONTEXT === undefined;

// Vite probes mapped drives before loading the config. Both runners capture spawn before test setup.
if (nodeTest || (vitest && process.platform === "win32")) {
  const { subscribe } = require("node:diagnostics_channel");
  const { realpathSync } = require("node:fs");
  const self = realpathSync(__filename);
  const isSelf = (file) => {
    try {
      return file !== undefined && realpathSync(file) === self;
    } catch {
      return false;
    }
  };

  subscribe("child_process", ({ process: child }) => {
    const spawn = child.spawn;
    child.spawn = function (options) {
      if (vitest) {
        options.windowsHide = true;
      } else if (options.file === process.execPath && options.env?.NODE_TEST_CONTEXT === "child-v8") {
        if (process.platform === "win32") options.windowsHide = true;
        // Keep the runner hook out of test files, their forks and their coverage.
        for (let index = options.args.length - 1; index > 0; index--) {
          const arg = options.args[index];
          if (arg.startsWith("--require=") && isSelf(arg.slice("--require=".length))) options.args.splice(index, 1);
          else if ((arg === "--require" || arg === "-r") && isSelf(options.args[index + 1])) options.args.splice(index, 2);
        }
      }
      return spawn.call(this, options);
    };
  });
}
