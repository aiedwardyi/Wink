import { Refusal } from "../../lab/t3/chat/chat.ts";
import { json } from "../http-helpers.ts";

export async function screenRoute(req, res, url, owner, lookup, getChat) {
  if (!owner) throw new Refusal(403, "Chat access denied");
  if (req.method !== "GET" || url.pathname !== "/api/t3/screen" || url.searchParams.size !== 1) {
    throw new Refusal(404, "Unknown chat route");
  }
  const id = url.searchParams.get("botId");
  const bot = id && lookup(id);
  if (!bot) throw new Refusal(404, "Chat not found");
  const { chat, run } = await getChat(bot);
  const { t3ThreadId: threadId } = await run(() => chat.screen());
  if (lookup(id)?.threadId !== bot.threadId) throw new Refusal(409, "Chat changed");
  res.setHeader("cache-control", "no-store");
  return json(res, 200, { url: "/api/t3/screen/" + encodeURIComponent(id) + "/" + encodeURIComponent(threadId) + "/", threadId });
}
