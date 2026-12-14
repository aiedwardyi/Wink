import { readFileSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { extname, join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "../../../..");
const src = join(root, "src").replaceAll("\\", "/");
const mime = { ".js": "text/javascript", ".css": "text/css", ".html": "text/html", ".woff2": "font/woff2",
  ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".webp": "image/webp", ".mp4": "video/mp4" };

export function setupSource(id) {
  if (id === src + "/lib/usage-stats.ts") {
    const exports = [...readFileSync(id, "utf8").matchAll(/^export function (\w+)/gm)];
    return 'export const FIRST_REPLY_KEY = "";\n' + exports.map(([, name]) => "export function " + name + "() {}").join("\n");
  }
  if (id !== src + "/components/EngineConnect.tsx") return;
  // The parent can stage Codex. There is no terminal command or clipboard fallback.
  let source = readFileSync(id, "utf8").replaceAll("\r\n", "\n");
  for (const [before, after] of [
    ["const missing = supported.filter(needsCli);", "const missing: InstanceInfo[] = [];"],
    ["const command = installCommandFor(instance.install, instance.installHost);\n    if (!canInstall || !command)", "if (!canInstall)"],
    ["await openEngineInstallOrCopy(id, command, false, pasteId(id))", "await window.ogb!.openEngineInstall!(id)"],
  ]) {
    if (!source.includes(before) || source.indexOf(before) !== source.lastIndexOf(before)) throw new Error("Unexpected setup control");
    source = source.replace(before, after);
  }
  return source;
}

export async function buildSetup(cacheDir) {
  const { build } = await import("vite");
  const { default: react } = await import("@vitejs/plugin-react");
  const { default: tailwind } = await import("@tailwindcss/vite");
  const result = await build({
    root, configFile: false, envFile: false, publicDir: false, logLevel: "error", cacheDir,
    resolve: { alias: { "@": src } },
    plugins: [{ name: "isolated-setup", enforce: "pre", load: setupSource }, react(), tailwind({ optimize: false })],
    build: { write: false, minify: false, target: "chrome140", rollupOptions: { input: join(import.meta.dirname, "index.html") } },
  });
  const assets = new Map();
  for (const file of result.output) {
    const ext = extname(file.fileName);
    if (mime[ext]) assets.set(ext === ".html" ? "/" : "/" + file.fileName, {
      mime: mime[ext], content: file.type === "asset" ? file.source : file.code,
    });
  }
  const fonts = join(root, "public/fonts");
  for (const name of await readdir(fonts)) {
    if (name.endsWith(".woff2")) assets.set("/fonts/" + name, { mime: mime[".woff2"], content: await readFile(join(fonts, name)) });
  }
  return assets;
}
