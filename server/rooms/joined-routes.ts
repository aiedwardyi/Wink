// /api/joined/: this PC's side of rooms it joined elsewhere. Local only (phone-auth
// LOCAL_ONLY_PREFIXES), so no relay caller reaches them; no reply carries the guest key.
import { roomModel } from "../../shared/room-model.ts";
import type { GuestClient, GuestResult } from "./guest-client.ts";
import { withVisitorMarks } from "./joined.ts";

const ROOM = /^\/api\/joined\/rooms\/([\w-]{1,64})(?:\/(send|leave|rejoin|read|notice|older|stop|owner))?$/;
const REACT = /^\/api\/joined\/rooms\/([\w-]{1,64})\/entries\/([\w-]{1,64})\/reactions$/;
const BOTS = /^\/api\/joined\/rooms\/([\w-]{1,64})\/bots(?:\/([\w-]{1,64}))?$/;
const SHARE = /^\/api\/joined\/rooms\/([\w-]{1,64})\/bots\/([\w-]{1,64})\/share$/;
const OWNER_ASK = /^\/api\/joined\/rooms\/([\w-]{1,64})\/owner-asks\/([\w-]{1,64})$/;
const WORKS = /^\/api\/joined\/rooms\/([\w-]{1,64})\/people\/([\w-]{1,64})\/works$/;
const PERSON = /^\/api\/joined\/rooms\/([\w-]{1,64})\/people\/([\w-]{1,64})$/;
const LOOK = /^\/api\/joined\/rooms\/([\w-]{1,64})\/bots\/([\w-]{1,64})\/look$/;
const PHOTO = /^\/api\/joined\/rooms\/([\w-]{1,64})\/photo$/;
const MODEL = /^\/api\/joined\/rooms\/([\w-]{1,64})\/bots\/([\w-]{1,64})\/model$/;
const INVITES = /^\/api\/joined\/rooms\/([\w-]{1,64})\/invites$/;
const OUTBOX = /^\/api\/joined\/rooms\/([\w-]{1,64})\/outbox\/([\w-]{16,80})$/;

type Reply = { status: number; body: unknown };

const notFound: Reply = { status: 404, body: { error: "not found" } };

function reply<T>(result: GuestResult<T> & { sendId?: string }, key: string): Reply {
  if (result.ok) return { status: 200, body: { [key]: result.value, ...(result.sendId ? { sendId: result.sendId } : {}) } };
  return { status: result.status, body: { error: result.error, ...(result.sendId ? { sendId: result.sendId } : {}), ...(result.groupId ? { groupId: result.groupId } : {}) } };
}

const field = (body: unknown, name: string): unknown =>
  body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>)[name] : undefined;

export async function joinedRoute(
  method: string, path: string, client: Pick<GuestClient, "start" | "rooms" | "room" | "join" | "send" | "leave" | "rejoin" | "remove" | "read" | "react" | "notice" | "older" | "addBot" | "removeBot" | "shareBot" | "answerOwnerAsk" | "settleOnHost" | "setWorks" | "invite" | "removePerson" | "updateLook" | "updatePhoto" | "updateModel"> & Partial<Pick<GuestClient, "stopOnHost" | "ownerAction" | "changePost">>, body: () => Promise<unknown>,
  query = new URLSearchParams(),
  localBot: (botId: string) => { id: string; name: string; color: string; mascotStyle?: string | null } | null = () => null,
  stopMine: (roomId: string, seq?: number) => Promise<void> = async () => {},
  botCaller = false,
): Promise<Reply | null> {
  if (!path.startsWith("/api/joined/")) return null;
  client.start();
  if (path === "/api/joined/rooms") return method === "GET" ? { status: 200, body: { rooms: client.rooms() } } : notFound;
  if (path === "/api/joined/join") {
    if (method !== "POST") return notFound;
    const code = field(await body(), "code");
    return typeof code === "string" ? reply(await client.join(code), "room") : { status: 400, body: { error: "bad-code" } };
  }
  const reaction = REACT.exec(path);
  if (reaction) {
    if (method !== "POST") return notFound;
    const tap = await body();
    return reply(await client.react(reaction[1]!, reaction[2], field(tap, "emoji"), field(tap, "on")), "marks");
  }
  const bots = BOTS.exec(path);
  if (bots) {
    if (bots[2]) return method === "DELETE" ? reply(await client.removeBot(bots[1]!, bots[2]), "removed") : notFound;
    if (method !== "POST") return notFound;
    const botId = field(await body(), "botId");
    const bot = typeof botId === "string" ? localBot(botId) : null;
    return bot ? reply(await client.addBot(bots[1]!, bot.id, bot.name, bot.color, bot.mascotStyle), "bot") : { status: 404, body: { error: "no such bot" } };
  }
  const share = SHARE.exec(path);
  if (share) return method === "POST" ? reply(await client.shareBot(share[1]!, share[2]!, field(await body(), "on")), "shared") : notFound;
  const ownerAsk = OWNER_ASK.exec(path);
  if (ownerAsk) {
    if (method !== "POST") return notFound;
    const sent = await body();
    const choice = field(sent, "choice");
    const question = typeof choice === "string" ? { choice } : field(sent, "dismissed") === true ? { dismissed: true as const } : null;
    return reply(await (question ? client.settleOnHost(ownerAsk[1]!, ownerAsk[2]!, question) : client.answerOwnerAsk(ownerAsk[1]!, ownerAsk[2]!, field(sent, "answer"))), "ok");
  }
  const look = LOOK.exec(path);
  if (look) {
    if (method !== "POST") return notFound;
    const mine = client.rooms().find((room) => room.roomId === look[1])?.myBots?.find((bot) => bot.id === look[2]);
    const bot = mine && localBot(mine.botId);
    const portrait = field(await body(), "portrait");
    if (!bot || (portrait !== undefined && typeof portrait !== "string")) return notFound;
    return reply(await client.updateLook(look[1]!, look[2]!, { mascotStyle: bot.mascotStyle ?? undefined, portrait }), "updated");
  }
  const model = MODEL.exec(path);
  if (model) {
    if (method !== "POST") return notFound;
    // only the engine and the model name leave this PC; anything else in the body stays here
    const sent = field(await body(), "model");
    const checked = sent === undefined || sent === null ? undefined : roomModel(sent);
    if (sent !== undefined && sent !== null && !checked) return { status: 400, body: { error: "bad model" } };
    return reply(await client.updateModel(model[1]!, model[2]!, checked), "updated");
  }
  const photo = PHOTO.exec(path);
  if (photo) {
    if (method !== "POST") return notFound;
    const portrait = field(await body(), "portrait");
    if (portrait !== undefined && typeof portrait !== "string") return { status: 400, body: { error: "bad portrait" } };
    return reply(await client.updatePhoto(photo[1]!, portrait), "updated");
  }
  const invite = INVITES.exec(path);
  if (invite) {
    if (method !== "POST") return notFound;
    const code = await client.invite(invite[1]!);
    return code.ok ? { status: 200, body: code.value } : reply(code, "code");
  }
  const person = PERSON.exec(path);
  if (person) return method === "DELETE" ? reply(await client.removePerson(person[1]!, person[2]!), "removed") : notFound;
  const works = WORKS.exec(path);
  if (works) return method === "POST" ? reply(client.setWorks(works[1]!, works[2]!, field(await body(), "on")), "works") : notFound;
  const waiting = OUTBOX.exec(path);
  if (waiting && client.changePost) {
    if (method === "DELETE") return reply(client.changePost(waiting[1]!, waiting[2]!), "removed");
    if (method === "PATCH") return reply(client.changePost(waiting[1]!, waiting[2]!, field(await body(), "text") ?? null), "changed");
    return notFound;
  }
  const route = ROOM.exec(path);
  if (!route) return notFound;
  const [, roomId, action] = route as unknown as [string, string, "send" | "leave" | "rejoin" | "read" | "notice" | "older" | "stop" | "owner" | undefined];
  if (!action) {
    if (method === "DELETE") return reply(await client.remove(roomId), "removed");
    const room = method === "GET" ? client.room(roomId, Number(query.get("limit")) || undefined, Number(query.get("from")) || undefined) : null;
    return room ? { status: 200, body: { room: { ...room, entries: withVisitorMarks(roomId, room.entries) } } } : notFound;
  }
  if (method !== "POST") return notFound;
  if (action === "owner") {
    if (botCaller || !client.ownerAction) return { status: 403, body: { error: "forbidden" } };
    const result = await client.ownerAction(roomId, await body());
    return result.ok ? { status: 200, body: result.value } : reply(result, "ok");
  }
  if (action === "stop") {
    const seq = field(await body(), "seq");
    if (seq !== undefined && client.stopOnHost) {
      if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 0) return { status: 400, body: { error: "bad request" } };
      const [result] = await Promise.all([client.stopOnHost(roomId, seq), stopMine(roomId, seq)]);
      return reply(result, "ok");
    }
    await stopMine(roomId);
    return { status: 200, body: { ok: true } };
  }
  if (action === "leave") return reply(await client.leave(roomId), "room");
  if (action === "rejoin") return reply(await client.rejoin(roomId, field(await body(), "code")), "room");
  const fields = await body();
  if (action === "read") return reply(client.read(roomId, field(fields, "seq")), "room");
  if (action === "older") return reply(await client.older(roomId, field(fields, "before")), "more");
  if (action === "notice") return reply(await client.notice(roomId, field(fields, "entryId") ?? null), "result");
  const sent = await client.send(roomId, field(fields, "text"), field(fields, "replyToId"), field(fields, "sendId"), field(fields, "fileIds"), field(fields, "mentionIds"), field(fields, "questionId"), field(fields, "mentionAt"));
  return sent.ok && !sent.value ? { status: 202, body: { sendId: sent.sendId } } : reply(sent, "entry");
}
