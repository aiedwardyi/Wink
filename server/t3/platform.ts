const archives = new Map([
  ["win32-x64", "44af39d648fccec3ae5a5c9163d527432052812bd8025c774202f0db70012219"],
  ["darwin-arm64", "a9cb55a39c98e7d135e966edccc222a08c7ddba23c950e6730a3e045efd714b1"],
]);

export function chatRuntime(platform = process.platform, arch = process.arch) {
  const target = `${platform}-${arch}`;
  const digest = archives.get(target);
  if (!digest) return;
  const windows = platform === "win32";
  return { target, digest, binary: windows ? "t3.exe" : "t3", extension: windows ? "zip" : "tar.gz" };
}

// Both Mac targets share one Vite build. Stamp the final choice in each copy.
export function chatHtml(html: string, platform = process.platform, arch = process.arch) {
  const clean = html.replace(' data-wink-chat="new"', "");
  return chatRuntime(platform, arch) ? clean.replace("<html ", '<html data-wink-chat="new" ') : clean;
}
