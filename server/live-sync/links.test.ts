import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";

import { afterEach, expect, it, vi } from "vitest";

import { listenLocal } from "../phone-relay/testing/net.ts";
import { keepsRelayPlace } from "../phone-relay/via.ts";
import type { LiveSyncAuth, LiveSyncPeerClient } from "./auth.ts";
import { answerLink, askLink, askText } from "./links.ts";

const studio = createServer();
const desk = createServer();
vi.mock("node:https", () => ({ request: (options: object, answered: (res: IncomingMessage) => void) => {
  const req = httpRequest({ ...options }, answered);
  const wait = req.setTimeout.bind(req);
  req.setTimeout = (ms, ended) => wait(ms / 100, ended);
  return req;
} }));

afterEach(() => {
  for (const server of [studio, desk]) { server.closeAllConnections(); server.close(); }
});

it("ends its wait for a PC that falls silent in the middle of the handshake", async () => {
  const stalled = createServer((_req, res) => { res.writeHead(200, { "content-length": "900" }); res.write("{"); });
  const at = await listenLocal(stalled);
  // SAFETY: the handshake stops before any other step.
  const client = { createChallengeRequest: () => ({}), parseChallengeResponse: () => null } as unknown as LiveSyncPeerClient;
  expect(await askText(client, `https://127.0.0.1:${at}`, "/api/threads/t1/local-page")).toBeNull();
  stalled.closeAllConnections();
  stalled.close();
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

it.each([[true, 200], [false, 403]])("keeps the place of another PC on a full one only once it proved itself (%s)", async (ok, status) => {
  // SAFETY: answerLink asks for these two and nothing else.
  const auth = { verifyHandshake: async () => ({ ok, session: { peerDeviceId: "pc-b" } }), isSessionEligible: () => true } as unknown as LiveSyncAuth;
  let kept: boolean | undefined;
  const asked = createServer((req, res) => {
    void answerLink(auth, req, res, () => {}, (_req, answer) => void answer.end("clip")).then(() => (kept = keepsRelayPlace(req.socket)));
  });
  const port = await listenLocal(asked);
  const path = `/live?${new URLSearchParams({ to: "/api/threads/t1/linked-file?path=clip.mp4" })}`;
  expect(await new Promise((resolve) => httpRequest({ port, path }, (res) => resolve(res.statusCode)).end())).toBe(status);
  expect(kept).toBe(ok);
  asked.closeAllConnections();
  asked.close();
});
