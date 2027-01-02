import { readFileSync } from "node:fs";

import { afterAll, expect, it, vi } from "vitest";

interface Ask {
  id: string;
  tool: string;
  input: object;
}

const io = await vi.hoisted(async () => {
  const { PassThrough } = await import("node:stream");
  const asks: Ask[] = [];
  const answers = new PassThrough();
  const broker = Object.assign(answers, {
    destroyed: false,
    write: (line: string) => {
      const ask: Ask = JSON.parse(line);
      asks.push(ask);
      const decision = ask.tool === "deny" ? { behavior: "deny", message: "한글🙂" } : { behavior: "allow" };
      const bytes = Buffer.from(`${JSON.stringify({ t: "answer", id: ask.id, ...decision })}\n`);
      setImmediate(() => {
        for (const byte of bytes) answers.push(Buffer.from([byte]));
      });
    },
  });
  const stdin = new PassThrough();
  const own = Object.getOwnPropertyDescriptor(process, "stdin")!;
  Object.defineProperty(process, "stdin", { value: stdin, configurable: true });
  return { asks, broker, stdin, giveBack: () => Object.defineProperty(process, "stdin", own) };
});
vi.mock("node:net", () => ({ connect: () => io.broker }));

import "./permission-proxy.ts";

afterAll(() => {
  io.giveBack();
  vi.restoreAllMocks();
});

it("answers a real engine's ask, whole letters also when it comes in pieces", async () => {
  const { reply } = JSON.parse(readFileSync(new URL("../test/fixtures/recorded/claude/permission-ask.json", import.meta.url), "utf8"));
  const said: { id: number | string; result?: { content: { text: string }[]; tools: { name: string }[] }; error?: { code: number } }[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation((line) => said.push(JSON.parse(String(line))) > 0);
  const tell = async (bytes: Buffer) => {
    io.stdin.write(bytes);
    await new Promise(setImmediate);
  };
  for (const message of [reply.discover, reply.initialize, reply.list]) await tell(Buffer.from(`${JSON.stringify(message)}\n`));
  const call = Buffer.from(`${JSON.stringify(reply.call)}\n`);
  const half = call.indexOf("한") + 1;
  await tell(call.subarray(0, half));
  await tell(call.subarray(half));
  await vi.waitFor(() => expect(said).toHaveLength(4));
  const { tool_name: tool, input } = reply.call.params.arguments;
  expect(io.asks).toEqual([expect.objectContaining({ tool, input })]);
  expect([said[0]!.error!.code, said[2]!.result!.tools.map(({ name }) => name)]).toEqual([-32601, ["approve"]]);
  expect(JSON.parse(said[3]!.result!.content[0]!.text)).toEqual({ behavior: "allow", updatedInput: input });

  reply.call.params.arguments.tool_name = "deny";
  await tell(Buffer.from(`${JSON.stringify(reply.call)}\n`));
  await vi.waitFor(() => expect(said).toHaveLength(5));
  expect(JSON.parse(said[4]!.result!.content[0]!.text)).toEqual({ behavior: "deny", message: "한글🙂" });
});
