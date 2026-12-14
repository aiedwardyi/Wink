import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { freemem, setPriority, constants } from "node:os";
import { extname, join, resolve } from "node:path";
import { build, normalizePath } from "vite";
import react from "@vitejs/plugin-react";
import tailwind from "@tailwindcss/vite";

const pin = "868996e45ba85072b743a4944a6c2f74e1099240";
const here = "lab/t3/setup";
const src = normalizePath(resolve("src"));
const lock = "C:/Users/user/Desktop/Projects/Orbit-extras/Orbit-cards/HEAVY.lock";
const mime = { ".js": "text/javascript", ".css": "text/css", ".html": "text/html", ".woff2": "font/woff2",
  ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".webp": "image/webp" };

function available() {
  if (existsSync(lock) || freemem() < 6 * 2 ** 30) throw new Error("Wait for the heavy lock and 6 GB free RAM");
  if (import.meta.main && process.argv.includes("--check")) {
    const now = new Date();
    const minute = now.getHours() * 60 + now.getMinutes();
    if (minute >= 105 && minute < 450) throw new Error("Outside daytime proof hours");
  }
}

export async function render(before) {
  available();
  const result = await build({
    configFile: false, envFile: false, publicDir: false, logLevel: "error",
    cacheDir: join(process.env.TEMP, "vite"),
    resolve: { alias: [
      { find: /^@\/state\/store$/, replacement: resolve(here, "fixture.ts") },
      { find: "@", replacement: src },
    ] },
    plugins: [{
      name: "offline-setup", enforce: "pre",
      load(id) {
        if (id === src + "/lib/usage-stats.ts") {
          const exports = [...readFileSync(id, "utf8").matchAll(/^export function (\w+)/gm)];
          return 'export const FIRST_REPLY_KEY = "";\n' + exports.map(([, name]) => "export function " + name + "() {}").join("\n");
        }
        if (before && id.startsWith(src + "/") && /\/(AccountConnections|EngineSetup|EngineConnect|EnginesSettings)\.tsx$|\/i18n-catalog\.ts$/.test(id)) {
          return execFileSync("git", ["show", pin + ":src" + id.slice(src.length)], { windowsHide: true, encoding: "utf8", maxBuffer: 2 ** 22 });
        }
      },
    }, react(), tailwind()],
    build: { write: false, minify: false, target: "chrome140", rollupOptions: { input: resolve(here, "index.html") } },
  });
  const files = new Map();
  for (const part of result.output) files.set("/" + part.fileName, part.type === "asset" ? part.source : part.code);
  const server = createServer((req, res) => {
    const path = new URL(req.url, "http://127.0.0.1").pathname;
    const file = path === "/" ? "/" + here + "/index.html" : path;
    const font = /^\/fonts\/[\w.-]+\.woff2$/.test(file) && join("public", file);
    const data = files.get(file) ?? (font && existsSync(font) ? readFileSync(font) : null);
    if (req.method !== "GET" || data == null) return res.writeHead(404).end();
    res.writeHead(200, {
      "content-type": mime[extname(file)] ?? "application/octet-stream", "cache-control": "no-store",
      "content-security-policy": "default-src 'self'; connect-src 'none'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'",
    });
    res.end(data);
  });
  await new Promise((ready, reject) => server.once("error", reject).listen(0, "127.0.0.1", ready));
  const url = "http://127.0.0.1:" + server.address().port + "/";
  return { url, close: () => new Promise((done) => server.close(done)) };
}

setPriority(0, constants.priority.PRIORITY_BELOW_NORMAL);
if (import.meta.main && process.argv.includes("--check")) {
  const { verify } = await import("./proof.mjs");
  await verify(render);
} else if (import.meta.main) {
  const { url } = await render(process.argv.includes("--before"));
  console.log("Offline first run", url);
  console.log("Return-code retry", url + "?screen=connections&state=paste&fail=submit");
  console.log("Korean", url + "?screen=connections&state=paste&lang=ko&theme=light");
  console.log("Use only disposable test input. Ctrl+C stops this preview.");
}
