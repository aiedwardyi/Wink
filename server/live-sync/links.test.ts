import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";

import { afterEach, expect, it, vi } from "vitest";

import { listenLocal } from "../phone-relay/testing/net.ts";
import type { LiveSyncPeerClient } from "./auth.ts";
import { askLink } from "./links.ts";

const studio = createServer();
const desk = createServer();
vi.mock("node:https", () => ({ request: (options: object, answered: (res: IncomingMessage) => void) => httpRequest({ ...options }, answered) }));

afterEach(() => {
  for (const server of [studio, desk]) { server.closeAllConnections(); server.close(); }
});

it("lets go of the other PC's answer when the viewer left while that PC was asked", async () => {
  let viewer: ServerResponse | undefined;
  const closed = new Promise<string>((resolve) => {
    studio.on("request", (req: IncomingMessage, res: ServerResponse) => {
      if (req.method === "POST") return void res.end("{}");
      res.on("close", () => resolve("let go"));
      viewer!.on("close", () => {
        res.writeHead(200);
        res.write("the first bytes of a long clip");
      }).destroy();
    });
  });
  const at = await listenLocal(studio);
  // SAFETY: askLink takes these three steps of the handshake and nothing else.
  const client = { createChallengeRequest: () => ({}), parseChallengeResponse: () => ({}), completeChallenge: () => ({ header: "proof" }) } as unknown as LiveSyncPeerClient;
  const answered = new Promise((resolve) => {
    desk.on("request", (req: IncomingMessage, res: ServerResponse) => {
      viewer = res;
      resolve(askLink(client, `https://127.0.0.1:${at}`, req, res, { grant: "g", row: "m1", link: "clip.mp4" }, () => false));
    });
  });
  const port = await listenLocal(desk);
  httpRequest({ port, path: "/api/threads/t1/linked-file?path=clip.mp4" }).on("error", () => {}).end();
  expect(await answered).toBe(true);
  expect(await closed).toBe("let go");
});
