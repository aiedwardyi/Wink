import { readFileSync } from "node:fs";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { join } from "node:path";

function pageFiles(staticDir: string): string[] {
  try {
    return [...readFileSync(join(staticDir, "index.html"), "utf8").matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((match) => match[1]!);
  } catch {
    return [];
  }
}

/** Loading the harness holds this thread for seconds on a slow PC, so a page the window does not have yet gets its files first. */
export function waitForFirstPage(server: Server, staticDir: string | null = null, timeoutMs = 1_500): Promise<void> {
  return new Promise((resolve) => {
    const left = new Set(staticDir ? pageFiles(staticDir) : []);
    let page = false;
    const finish = () => {
      clearTimeout(timer);
      server.off("request", request);
      resolve();
    };
    const request = (req: IncomingMessage, res: ServerResponse) => {
      const path = (req.url ?? "").split("?")[0]!;
      const isPage = path === "/" || path === "/index.html";
      if (req.method !== "GET" || (!isPage && !left.has(path))) return;
      timer.refresh();
      const sent = () => {
        left.delete(path);
        if (isPage) page = true;
        // 304: the window kept this page, and its files with it.
        if (isPage && res.statusCode === 304) left.clear();
        if (page && !left.size) finish();
        else timer.refresh();
      };
      if (res.writableFinished) sent();
      else res.once("finish", sent);
    };
    const timer = setTimeout(finish, timeoutMs);
    timer.unref();
    server.on("request", request);
  });
}
