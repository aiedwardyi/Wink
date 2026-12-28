import type { Readable } from "node:stream";

export function readCliText(stream: Readable, onText: (chunk: string) => void): void {
  // A standby can hand over the pipe halfway through a character.
  if (!stream.readableEncoding) stream.setEncoding("utf8");
  stream.on("data", onText);
}
