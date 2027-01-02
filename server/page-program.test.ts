import { createServer, type RequestListener, type Server } from "node:http";

import { afterEach, expect, it } from "vitest";

import { pageProgram } from "./page-program.ts";
import { listenLocal } from "./phone-relay/testing/net.ts";

const servers: Server[] = [];
afterEach(() => { for (const server of servers.splice(0)) server.close(); });

/** What a tap on a page of this program finds. The system says nothing of who listens, so this process does not stand for Wink. */
async function found(answer: RequestListener) {
  const server = createServer(answer);
  servers.push(server);
  const port = await listenLocal(server);
  return pageProgram({ host: "127.0.0.1", port, path: "/board" }, async () => { throw new Error("no such program"); });
}

it("takes a page that asks for a name and password, whatever else it says with that", async () => {
  for (const more of [{ "content-type": "text/plain" }, { "content-type": "application/json" }, {}]) {
    expect(await found((_req, res) => void res.writeHead(401, { "www-authenticate": 'Basic realm="Board"', ...more }).end("Unauthorized"))).toMatchObject({ address: "127.0.0.1" });
  }
  expect(await found((_req, res) => void res.writeHead(401, { "content-type": "text/plain" }).end("Unauthorized"))).toBeNull();
});

it("knows Wink by its answer, not by its name in a page", async () => {
  expect(await found((_req, res) => void res.writeHead(200, { "content-type": "text/html" }).end('<title>Notes</title><script>const app = "openmausbot"</script>'))).toMatchObject({ address: "127.0.0.1" });
  expect(await found((req, res) => void res.writeHead(200, { "content-type": req.url === "/api/health" ? "application/json" : "text/html" }).end('{"app":"openmausbot","pid":1}'))).toBeNull();
});
