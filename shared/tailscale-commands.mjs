export function tailscaleCommands(platform) {
  if (platform === "win32") return ["tailscale", "C:\\Program Files\\Tailscale\\tailscale.exe"];
  // The Mac app puts no tailscale on PATH unless its CLI integration is turned on.
  return platform === "darwin" ? ["tailscale", "/Applications/Tailscale.app/Contents/MacOS/Tailscale"] : ["tailscale"];
}
