// The guests' door for a real browser: a made-up group in a home of its own, over https on localhost.
//   node server/testing/guest-home.ts [port] [folder with the built page]
// The port after it is the team's side: open http://127.0.0.1:<port + 1>/ for what it can do.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer as createHttp } from "node:http";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { TLSSocket } from "node:tls";

const [, , wanted = "8643", ui = "dist"] = process.argv;
const port = Number(wanted);
const home = resolve(process.env.OMB_DATA_DIR ?? mkdtempSync(join(tmpdir(), "wink-guest-home-")));
if (/[\\/]\.orbit([\\/]|$)/i.test(home)) throw new Error("guest-home needs a folder of its own, never the real one");
process.env.OMB_DATA_DIR = home;
mkdirSync(home, { recursive: true });

const { PHONE_RELAY_OFF } = await import("../../shared/relay-protocol.ts");
const { VISITOR_PAGE } = await import("../../shared/visitors.ts");
const { serveEarlyRequest } = await import("../early-listen.ts");
const { PhoneAccess } = await import("../phone-access.ts");
const { TestCa } = await import("../phone-relay/testing/pki.ts");
const { isRelayRequest, markRelaySocket } = await import("../phone-relay/via.ts");
const { configureRoomAsks } = await import("../rooms/asks.ts");
const { saveGroupPlan } = await import("../group-steps.ts");
const { recentRoomEntries } = await import("../rooms/db.ts");
const { configureRoomDoor, handleRoomDoor } = await import("../rooms/door.ts");
const { createInvite } = await import("../rooms/invites.ts");
const { writeRoomEntry } = await import("../rooms/mirror.ts");
const { createPeopleOnlyRoom } = await import("../rooms/people-only.ts");
const { hostedSend } = await import("../rooms/send.ts");
const { endVisitors, putVisitorOut } = await import("../rooms/visitor-door.ts");
const { makeVisitorLink, roomVisitors, visitorLink } = await import("../rooms/visitors.ts");
const { Store } = await import("../store.ts");
type Group = import("../rooms/asks.ts").HostedGroup;

const host = `localhost:${port}`;
const store = new Store(() => ({ instanceId: "none", model: "none" }));
configureRoomAsks({
  store, hostName: () => "Edward", instance: () => null, dispatch: () => {}, stopTurn: async () => {}, endSession: async () => {},
  alert: (line) => console.log("alert:", JSON.stringify(line)),
} as Parameters<typeof configureRoomAsks>[0]);
configureRoomDoor({ store, hostName: () => "Edward" });

const scout = store.bots.find((bot) => bot.name === "Scout") ?? store.patchBot(store.createBot().id, { name: "Scout", color: "teal" })!;
const group = (store.groups.find((each) => each.hosted) ?? store.createGroup("Menu for Harbor Cafe", [scout.id], false, undefined, undefined, { roomId: createPeopleOnlyRoom("Menu for Harbor Cafe").id })) as Group;
const { roomId } = group.hosted;
const says = (text: string, to?: string) => hostedSend(group, { kind: "host" }, text, to).entry;
const botSays = (text: string, to?: string) => writeRoomEntry(store, group, { author: { kind: "bot", id: scout.id, name: scout.name }, text, ...(to ? { replyToId: to } : {}) }).entry;
const link = () => {
  makeVisitorLink(roomId);
  const { id, secret } = visitorLink(roomId)!;
  return `https://${host}${VISITOR_PAGE}#${id}.${secret}`;
};
if (!recentRoomEntries(roomId, 1).length) {
  says("Internal: the old price list is at C:\\Clients\\Harbor\\prices.xlsx. A guest must never see this line.");
  link();
  says("Hi! This is the group for the new menu.");
  botSays("**First draft is ready.**\n\n| Dish | Price |\n|---|---|\n| Pasta | $14 |\n| Soup | $8 |\n\nThe file is C:\\Clients\\Harbor\\menu-v1.pdf.");
}

const actions: Record<string, (ask: URLSearchParams) => unknown> = {
  link,
  end: () => endVisitors(roomId),
  out: (ask) => putVisitorOut(roomId, roomVisitors(roomId).find(({ id, name }) => [id, name].includes(ask.get("who") ?? ""))?.id ?? ""),
  delete: () => store.deleteGroup(group.id),
  say: (ask) => says(ask.get("text") ?? "hello", ask.get("to") ?? undefined),
  bot: (ask) => botSays(ask.get("text") ?? "done", ask.get("to") ?? undefined),
  react: (ask) => void store.toggleReaction(group.threadId, store.messagesFor(group.threadId).findLast((row) => row.roomEntryId)!.id, ask.get("emoji") ?? "👍", "user"),
  busy: (ask) => void store.patchGroup(group.id, { busyBotId: ask.get("on") === "0" ? undefined : scout.id }),
  // /plan?goal=The menu&steps=*Collect the dishes|>Draw it|Print it
  plan: (ask) => saveGroupPlan(group.threadId, scout.id, Date.now(), {
    goal: ask.get("goal") ?? undefined,
    plan: ask.get("steps")?.split("|").map((step) => ({ step: step.replace(/^[*>]/, ""), status: step.startsWith("*") ? "done" : step.startsWith(">") ? "active" : "pending" })),
  }, undefined, group, store),
  rename: (ask) => void store.patchGroup(group.id, { name: ask.get("text") ?? "Menu" }),
  code: () => { const { invite, secret } = createInvite(roomId, "Mina", ["Edward"]); return `wkr1:${host}:${invite.id}.${secret}`; },
  guests: () => roomVisitors(roomId),
  log: () => recentRoomEntries(roomId, 100),
  rows: () => store.messagesFor(group.threadId),
  stop: () => void setImmediate(() => process.exit()),
};

const relay = { status: () => ({ ...PHONE_RELAY_OFF, state: "connected" as const, host }), stop: async () => {} };
const access = new PhoneAccess({
  dataDir: home, env: {}, staticDir: resolve(ui), config: () => ({ base: "wink.test", enabled: true }), saveEnabled: () => {}, start: () => relay,
  // x-test-peer stands for the address the relay names
  loadClient: async () => ({ start: () => relay, enroll: async () => {}, googleEnroll: async () => ({ ok: true }), peer: (req) => String(req.headers["x-test-peer"] ?? "127.0.0.1") }),
  room: handleRoomDoor,
});
const ca = await TestCa.create();
const { keyPem, certPem } = await ca.issue("localhost");
writeFileSync(join(home, "ca.pem"), ca.certPem);
const door = createServer({ key: keyPem, cert: certPem }, async (req, res) => {
  if (isRelayRequest(req) && (await access.gate(req, res)).handled) return;
  if (!serveEarlyRequest(req, res, { staticDir: resolve(ui) })) res.writeHead(404).end();
});
door.on("secureConnection", (socket: TLSSocket) => markRelaySocket(socket));
await access.start((req, res) => void door.emit("request", req, res));
door.listen(port, "127.0.0.1");
createHttp((req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const act = actions[url.pathname.slice(1)];
  const answer = act ? act(url.searchParams) ?? "ok" : { team: Object.keys(actions).map((name) => `/${name}`), link: link(), certificate: join(home, "ca.pem"), home };
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answer, null, 2) + "\n");
}).listen(port + 1, "127.0.0.1", () => console.log(`guest link: ${link()}\nteam: http://127.0.0.1:${port + 1}/\nhome: ${home}`));
