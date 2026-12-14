import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";

import { deviceUrl } from "./codex.mjs";

const policy = [
  "default-src 'none'", "script-src 'self'", "style-src 'self' 'unsafe-inline'",
  "connect-src 'self'", "img-src 'self' data: blob:", "font-src 'self' data:", "media-src 'self'",
  "base-uri 'none'", "frame-ancestors 'none'", "form-action 'none'",
].join("; ");

function setupHandler({ origin, token, assets, request }) {
  return async (req, res) => {
    const { headers, url: path, method } = req;
    const json = (status, value = {}) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(value));
    };
    res.setHeader("cache-control", "no-store");
    res.setHeader("content-security-policy", policy);
    res.setHeader("referrer-policy", "no-referrer");
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("permissions-policy", "clipboard-read=(), clipboard-write=(), microphone=(), camera=()");
    if (req.socket.remoteAddress !== "127.0.0.1" || !token || headers["x-trial"] !== token ||
        "http://" + headers.host !== origin || (headers.origin !== undefined && headers.origin !== origin) ||
        (method !== "GET" && headers.origin !== origin) ||
        (headers["sec-fetch-site"] && !["same-origin", "none"].includes(headers["sec-fetch-site"]))) {
      return json(403);
    }
    if (method !== "POST" && (headers["transfer-encoding"] || Number(headers["content-length"] ?? 0) !== 0)) {
      return json(400);
    }
    const asset = method === "GET" && assets.get(path);
    if (asset) {
      res.writeHead(200, { "content-type": asset.mime });
      res.end(asset.content);
      return;
    }
    let body;
    if (method === "POST") {
      if (headers["content-type"] !== "application/json") return json(415);
      const chunks = [];
      let size = 0;
      try {
        for await (const chunk of req) {
          size += chunk.length;
          if (size > 128) return json(413);
          chunks.push(chunk);
        }
        body = JSON.parse(Buffer.concat(chunks).toString());
      } catch { return json(400); }
    }
    try {
      const reply = await request({ path, method, owner: headers["x-wink-client"], body });
      json(reply.status, reply.body);
    } catch { json(503); }
  };
}

function openBrowser(url) {
  spawn("rundll32.exe", ["url.dll,FileProtocolHandler", url], { detached: true, stdio: "ignore" }).unref();
}

export async function serveSetup(setup, assets, createServer, openLink = openBrowser) {
  const token = randomBytes(32).toString("hex");
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  server.on("request", setupHandler({ origin, token, assets, request: setup.request }));
  let closing;
  let opened = false;
  async function open(page) {
    if (opened || closing || page.url() !== "about:blank") throw new Error("Expected one fresh setup page");
    opened = true;
    page.once("close", close);
    await page.routeWebSocket("**/*", socket => socket.close());
    await page.route("**/*", route => {
      const req = route.request();
      if (closing || new URL(req.url()).origin !== origin) return route.abort();
      return route.continue({ headers: { ...req.headers(), "x-trial": token } });
    });
    // The host rules block every new tab. Only the exact sign-in link leaves, in the person's own browser.
    await page.context().route("**/*", async route => {
      const req = route.request();
      const tab = req.frame().page();
      if (!closing && tab !== page && req.isNavigationRequest() && req.url() === deviceUrl) openLink(deviceUrl);
      await route.abort();
      if (tab !== page) await tab.close();
    });
    await page.goto(origin);
  }

  function close() {
    return closing ??= Promise.all([
      setup.close(),
      new Promise(resolve => {
        server.close(resolve);
        server.closeAllConnections();
      }),
    ]).then(() => {});
  }
  return { open, finished: setup.finished, close };
}
