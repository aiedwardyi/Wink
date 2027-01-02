import { readFileSync } from "node:fs";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { join } from "node:path";
import { isLoopbackHost } from "./http-helpers.ts";

type Asker = { here: boolean; page: boolean; asked: boolean; sending: Set<ServerResponse> };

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
    // By address and browser: the windows of one browser share the files it kept.
    const askers = new Map<string, Asker>();
    const runs = (who: Asker) => who.page && who.asked && !who.sending.size && (who.here || ![...askers.values()].some((other) => other.here && other.page));
    const finish = () => {
      clearTimeout(timer);
      server.off("request", request);
      resolve();
    };
    const request = (req: IncomingMessage, res: ServerResponse) => {
      const path = (req.url ?? "").split("?")[0]!;
      const isPage = path === "/" || path === "/index.html";
      const chats = path === "/api/bots";
      if (req.method !== "GET" || (!isPage && !chats && !left.has(path))) return;
      const key = `${req.headers?.host} ${req.headers?.["user-agent"]}`;
      const who = askers.get(key) ?? { here: isLoopbackHost(req.headers?.host), page: false, asked: false, sending: new Set() };
      askers.set(key, who);
      if (chats) {
        // Its page runs by now, also on files kept from before an update and never asked for.
        who.asked = who.page;
        if (runs(who)) finish();
        return;
      }
      timer.refresh();
      who.sending.add(res);
      const sent = () => {
        who.sending.delete(res);
        left.delete(path);
        if (isPage) page = who.page = true;
        // 304: the window kept this page, and its files with it.
        if (isPage && res.statusCode === 304) left.clear();
        if ((page && !left.size) || runs(who)) finish();
        else timer.refresh();
      };
      if (res.writableFinished) return sent();
      res.once("finish", sent);
      res.once("close", () => {
        who.sending.delete(res);
        if (runs(who)) finish();
      });
    };
    const timer = setTimeout(finish, timeoutMs);
    timer.unref();
    server.on("request", request);
  });
}
