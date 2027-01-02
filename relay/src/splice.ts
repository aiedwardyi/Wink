// Joins a phone socket to a parked data channel (design section 3).
// `go` and the buffered ClientHello leave in one write; after that both
// directions are plain stream pipes with per-socket backpressure, no framing,
// no decryption and no application buffering.

import type { Socket } from "node:net";
import type { TLSSocket } from "node:tls";
import { encodeFrame } from "../../shared/relay-protocol.ts";

export interface SpliceOptions {
  phone: Socket;
  data: TLSSocket;
  /** Every byte read from the phone so far, ClientHello first. */
  buffered: Buffer;
  /** Phone IP for `go {peer}`. */
  peer: string;
  idleMs: number;
  onEnd: (stats: { bytesIn: number; bytesOut: number; durationMs: number }) => void;
  now?: () => number;
}

export interface SplicedPair {
  destroy(): void;
}

export function splice(opts: SpliceOptions): SplicedPair {
  const { phone, data } = opts;
  const now = opts.now ?? Date.now;
  const started = now();
  phone.setNoDelay(true);
  data.setNoDelay(true);
  phone.allowHalfOpen = true;
  data.allowHalfOpen = true;

  let done = false;
  const destroy = () => {
    if (done) return;
    done = true;
    phone.destroy();
    data.destroy();
    opts.onEnd({ bytesIn: phone.bytesRead, bytesOut: phone.bytesWritten, durationMs: now() - started });
  };

  data.write(Buffer.concat([encodeFrame({ type: "go", peer: opts.peer }), opts.buffered]));
  // A browser can keep its half open after the reply. A paused upload still needs the pipe.
  phone.once("finish", () => {
    if (!phone.isPaused() && !data.writableEnded) data.end();
  });
  for (const [source, target] of [[phone, data], [data, phone]] as const) {
    source.pipe(target);
    source.on("error", destroy);
    source.once("close", () => {
      // A clean close can precede the last write on the other socket.
      if (!source.readableEnded || target.writableFinished) destroy();
    });
    source.setTimeout(opts.idleMs, destroy);
  }
  return { destroy };
}
