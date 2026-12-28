// Which program answers a local page link, and that it is a web page and not Wink itself.
import { request, type IncomingMessage } from "node:http";

import type { localPage } from "../shared/local-page.ts";
import { readTextBody } from "./live-sync/feed.ts";
import { execText, type ExecText } from "./remote-access.ts";

type LocalPage = NonNullable<ReturnType<typeof localPage>>;
export interface PageProgram {
  address: string;
  /** null where the system does not say */
  pid: number | null;
}

// A page built on its first call takes its time, one silent this long is stuck.
const SILENT_MS = 30_000;

interface Listener { v6: boolean; any: boolean; pid: number }

/** Who listens on `port`; null when this system has no way to say. */
async function listeners(port: number, exec: ExecText): Promise<Listener[] | null> {
  if (process.platform === "win32") {
    const table = await exec("netstat", ["-ano"]).catch(() => null);
    return table === null ? null : table.split("\n").map((line) => line.trim().split(/\s+/))
      // The state's word is in the system's language, so go by the far end, which only a listener lacks.
      .filter(([kind, near, far]) => kind === "TCP" && near?.endsWith(`:${port}`) && far?.endsWith(":0"))
      .map(([, near, , , pid]) => ({ v6: near!.startsWith("["), any: /^(?:0\.0\.0\.0|\[::\]):/.test(near!), pid: Number(pid) }));
  }
  const listed = await exec("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fptn"]).catch((error) => error?.code === 1 ? "" : null);
  let pid = 0;
  let v6 = false;
  return listed === null ? null : listed.split("\n").flatMap((line) => {
    if (line[0] === "p") pid = Number(line.slice(1));
    if (line[0] === "t") v6 = line === "tIPv6";
    return line[0] === "n" ? [{ v6, any: line.startsWith("n*:"), pid }] : [];
  });
}

// No HTTP probe before the desktop knows which project owns the listener.
export async function previewPid(port: number, exec: ExecText = execText) {
  const found = await listeners(port, exec);
  const pid = found?.[0]?.pid;
  return pid && Number.isSafeInteger(pid) && pid > 0 && found!.every((row) => row.pid === pid) ? pid : undefined;
}

const ask = (address: string, { host, port }: LocalPage, path: string) => new Promise<IncomingMessage | null>((resolve, reject) => {
  const req = request({ host: address, port, path, headers: { host: `${host}:${port}`, accept: "text/html" }, agent: false, setHost: false }, resolve).on("error", () => resolve(null));
  req.setTimeout(SILENT_MS, () => { reject(new Error("silent")); req.destroy(); }).end();
});

const showsPage = ({ headers, statusCode }: IncomingMessage) => /^text\/html\b/i.test(headers["content-type"] ?? "") || headers.location !== undefined || (statusCode === 401 && headers["www-authenticate"] !== undefined);
const isWink = (health: string | null) => {
  try { return JSON.parse(health ?? "null")?.app === "openmausbot"; } catch { return false; }
};

/** Null when no web page answers there, or one of Wink's own does; throws when its program takes the call and says nothing. */
export async function pageProgram(page: LocalPage, exec: ExecText = execText): Promise<PageProgram | null> {
  const found = await listeners(page.port, exec);
  // A browser tries localhost in this order too.
  for (const address of page.host === "localhost" ? ["::1", "127.0.0.1"] : ["127.0.0.1"]) {
    const by = found?.find(({ v6, any }) => address === "::1" ? v6 : !v6 || any);
    if (found && !by) continue;
    if (by && (by.pid === process.pid || ("parentPort" in process && by.pid === process.ppid))) return null;
    const health = await ask(address, page, "/api/health");
    if (!health) continue;
    const said = await readTextBody(health, 4096);
    health.destroy();
    if (isWink(said)) return null;
    for (const path of [page.path.split("#")[0]!, "/"]) {
      const answer = await ask(address, page, path);
      answer?.destroy();
      if (answer && showsPage(answer)) return { address, pid: by?.pid ?? null };
    }
    return null;
  }
  return null;
}
