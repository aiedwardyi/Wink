// What both doors read of a request: a teammate's PC and a guest's page.
import type { IncomingMessage } from "node:http";

export type Body = { ok: true; value: unknown } | { ok: false; status: 400 | 413 };

/** Counted while reading; past `max` it answers 413 and never parses. */
export function readJson(req: IncomingMessage, max: number): Promise<Body> {
  return new Promise((resolve) => {
    if (Number(req.headers["content-length"] ?? 0) > max) return resolve({ ok: false, status: 413 });
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const finish = (body: Body) => {
      if (done) return;
      done = true;
      resolve(body);
    };
    req.on("data", (chunk: Buffer) => {
      if (done) return;
      size += chunk.length;
      if (size > max) return finish({ ok: false, status: 413 });
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        finish({ ok: true, value: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
      } catch {
        finish({ ok: false, status: 400 });
      }
    });
    req.on("error", () => finish({ ok: false, status: 400 }));
  });
}

export const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

export const bearerOf = (req: IncomingMessage) => /^Bearer (\S{1,256})$/.exec(req.headers.authorization ?? "")?.[1];
