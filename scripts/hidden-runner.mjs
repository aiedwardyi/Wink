import "../shared/process-launcher.mjs";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { connect, createServer } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);

if (process.platform !== "win32") {
  const child = spawn(process.execPath, args, { stdio: "inherit", windowsHide: true });
  const [code] = await once(child, "close");
  process.exitCode = code ?? 1;
} else if (args[0] === "--pipe") {
  const socket = connect(args[1]);
  await once(socket, "connect");
  const child = spawn(process.execPath, args.slice(2), { windowsHide: true, winkRunner: true, stdio: ["ignore", "pipe", "pipe"] });
  socket.on("close", () => child.kill());
  for (const [fd, stream] of [[1, child.stdout], [2, child.stderr]]) {
    stream.on("data", data => {
      if (!socket.write(fd + data.toString("base64") + "\n")) {
        stream.pause();
        socket.once("drain", () => stream.resume());
      }
    });
  }
  const [code] = await once(child, "close");
  socket.end("0" + (code ?? 1) + "\n");
} else {
  // conhost merges both streams and returns its own status. Carry the runner's results over a private pipe.
  const pipe = "\\\\.\\pipe\\wink-test-" + randomUUID();
  const server = createServer();
  server.listen(pipe);
  await once(server, "listening");
  let result;
  server.once("connection", socket => {
    server.close();
    result = (async () => {
      let status = 1;
      for await (const line of createInterface({ input: socket })) {
        if (line[0] === "0") status = Number(line.slice(1));
        else {
          const stream = line[0] === "1" ? process.stdout : process.stderr;
          if (!stream.write(Buffer.from(line.slice(1), "base64"))) await once(stream, "drain");
        }
      }
      return status;
    })();
  });
  try {
    const host = spawn(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "conhost.exe"),
      ["--headless", process.execPath, import.meta.filename, "--pipe", pipe, ...args],
      { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
    host.stdout.resume();
    await once(host, "close");
    process.exitCode = (await result) ?? 1;
  } finally {
    if (server.listening) server.close();
  }
}
