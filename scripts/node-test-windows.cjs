// node --test captures spawn before preloads run and starts one piped Node process per file.
if (process.execArgv.includes("--test") && process.env.NODE_TEST_CONTEXT === undefined) {
  const { subscribe } = require("node:diagnostics_channel");
  const { resolve } = require("node:path");
  const preload = process.execArgv.find((arg) =>
    arg.startsWith("--require=") && resolve(arg.slice("--require=".length)) === __filename);

  subscribe("child_process", ({ process: child }) => {
    const spawn = child.spawn;
    child.spawn = function (options) {
      if (options.file === process.execPath && options.env?.NODE_TEST_CONTEXT === "child-v8") {
        if (process.platform === "win32") options.windowsHide = true;
        // Keep the runner hook out of test files, their forks and their coverage.
        const index = options.args.indexOf(preload);
        if (index !== -1) options.args.splice(index, 1);
      }
      return spawn.call(this, options);
    };
  });
}
