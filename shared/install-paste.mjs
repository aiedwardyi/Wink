// Wink's own PATH predates any install, so each sign-in looks again: the registry PATH on Windows, and on macOS the native installers' dirs.
export const REFRESH_PATH = "$env:Path=$env:Path+';'+[Environment]::GetEnvironmentVariable('Path', 'Machine')+';'+[Environment]::GetEnvironmentVariable('Path', 'User')";
export const POSIX_PATH = 'export PATH="$HOME/.local/bin:$HOME/.grok/bin:$PATH"';

export function signInEnv(driverKind, platform) {
  if (driverKind === "antigravityAgent") return platform === "win32" ? "$env:AGY_CLI_DISABLE_AUTO_UPDATE='true'; " : "AGY_CLI_DISABLE_AUTO_UPDATE=true ";
  return platform === "win32" && driverKind === "claudeAgent" ? "$env:Path=(Join-Path $HOME '.local/bin')+';'+$env:Path; " : "";
}

/** The install to paste when no window could run it: it signs in after, as the install window would. */
export function pastedInstall({ command, signInCommand, driverKind }, platform) {
  if (!signInCommand || /\bYOUR_[A-Z0-9_]+\b/.test(signInCommand)) return command;
  return platform === "win32"
    ? `${command}; ${REFRESH_PATH}; ${signInEnv(driverKind, platform)}${signInCommand}`
    : `${command} && ${POSIX_PATH} && ${signInEnv(driverKind, platform)}${signInCommand}`;
}
