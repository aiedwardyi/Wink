import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Writable } from "node:stream";
import { onTestFinished } from "vitest";

import { serveLinkedFile, type ServeLinkedFileOptions } from "../linked-files.ts";

export function botFiles(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "wink-linked-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), body);
  }
  return root;
}

type Options = Partial<ServeLinkedFileOptions>;

export function linkedFetch(root: string, text: string, options: Options | ((req: IncomingMessage, res: ServerResponse) => Options) = {}): typeof fetch {
  const thread: ServeLinkedFileOptions = {
    bearerOk: true, remoteKey: undefined, who: { from: "app" }, threadId: "t1", deviceId: "home",
    messages: () => [{ id: "m1", role: "bot", text }],
    writerDeviceId: () => "home", rootsFor: () => [root],
  };
  const read: typeof fetch = async (input, init) => {
    const request = new Request(input instanceof Request ? input : new URL(String(input), "http://127.0.0.1"), init);
    const url = new URL(request.url);
    const req = {
      method: request.method,
      url: url.pathname + url.search,
      headers: { host: url.host, ...Object.fromEntries(request.headers) },
    } as IncomingMessage;
    const headers = new Headers();
    const chunks: Buffer[] = [];
    const res = Object.assign(new Writable({
      write(chunk: Buffer, _encoding, next) { chunks.push(chunk); next(); },
    }), {
      req,
      statusCode: 200,
      getHeader(name: string) { return headers.get(name) ?? undefined; },
      setHeader(name: string, value: unknown) {
        headers.set(name, String(value));
        return this;
      },
      writeHead(code: number, fields: OutgoingHttpHeaders = {}) {
        this.statusCode = code;
        for (const [name, value] of Object.entries(fields)) {
          if (value !== undefined) this.setHeader(name, value);
        }
        return this;
      },
    });
    const sent = once(res, "finish");
    const answer = res as unknown as ServerResponse;
    serveLinkedFile(req, answer, { ...thread, ...(typeof options === "function" ? options(req, answer) : options) });
    await sent;
    const to = headers.get("location");
    if (to && request.redirect === "follow") return read(new URL(to, url), init);
    const body = res.statusCode === 204 ? null : new Uint8Array(Buffer.concat(chunks));
    const reply = new Response(body, { status: res.statusCode, headers });
    Object.defineProperty(reply, "url", { value: url.href });
    return reply;
  };
  return read;
}
