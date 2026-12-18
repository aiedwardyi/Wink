const { spawn } = require("node:child_process");

module.exports = (file, args, env) => {
  const child = spawn(file, args, { windowsHide: true, stdio: "pipe", env: { ...process.env, ...env } });
  child.stdout.pipe(process.stdout);
  child.stderr.pipe(process.stderr);
  // A child that exits before reading its input closes the pipe under the forwarded write.
  child.stdin.on("error", () => {});
  process.stdin.pipe(child.stdin);
  child.on("close", (code) => {
    process.stdin.unpipe(child.stdin);
    process.stdin.pause();
    process.exitCode = code ?? 1;
  });
};
