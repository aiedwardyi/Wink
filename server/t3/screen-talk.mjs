import { resolve } from "node:path";
import { visibleText } from "../../shared/chat-text.ts";
import { redactSecrets, redactSecretsInText, StreamSecretMasker } from "../redact.ts";
import { savedMessage } from "./screen-media.ts";
import { peerLink } from "./screen-rows.mjs";
import { resolveBotId } from "../delegations.ts";
import { peerMessage, peerName, sentText } from "../../shared/peer-message.ts";

const SEND_TOOL = "mcp__t3-code__send_to_user";
const HIDDEN = "wink_hidden";
const PICTURE_NAME = /^[A-Za-z0-9-]+\.(?:png|jpg|jpeg|gif|webp)$/;
const LEAF = /(?:^|[._])(ask_bot|delegate_bot|show_image|generate_image|orchestrator_capabilities)$/;
const ATTACHMENT = /\/api\/attachments\/([A-Za-z0-9-]+\.(?:png|jpg|jpeg|gif|webp))/;
const TAIL = /\n+The user sees\b[\s\S]*$/;

/** A picture the bot showed, as the chat's own markdown. */
export function pictureMarkdown(name, caption) {
  if (typeof name !== "string" || !PICTURE_NAME.test(name)) return;
  const words = typeof caption === "string" ? visibleText(caption).trim() : "";
  const alt = words.replace(/[\[\]]/g, " ").replace(/\s+/g, " ").trim().slice(0, 120) || "image";
  const image = `![${alt}](/api/attachments/${name})`;
  return sentText(words ? `${image}\n\n${words}` : image);
}

function rosterOf(screen) {
  try {
    const bots = screen?.roster?.();
    return Array.isArray(bots) ? bots : [];
  } catch {
    return [];
  }
}

function selfOf(screen) {
  try {
    return screen?.current?.() ?? { id: "" };
  } catch {
    return { id: "" };
  }
}

function cwdOf(screen) {
  const cwd = selfOf(screen).cwd;
  return typeof cwd === "string" && cwd ? cwd : undefined;
}

function argsOf(item) {
  let input = item?.input;
  if (typeof input === "string") {
    try { input = JSON.parse(input); } catch { return {}; }
  }
  if (!input || typeof input !== "object") return {};
  let nested = input.arguments ?? input.args ?? input.tool_input;
  if (typeof nested === "string") {
    try { nested = JSON.parse(nested); } catch { nested = undefined; }
  }
  return nested && typeof nested === "object" ? nested : input;
}

function blockText(block) {
  if (typeof block === "string") return block;
  if (block && typeof block === "object" && typeof block.text === "string") return block.text;
  return "";
}

function outputText(output, nested = false) {
  if (typeof output === "string") {
    const trimmed = output.trim();
    if (!nested && (trimmed.startsWith("[") || trimmed.startsWith("{"))) {
      try { return outputText(JSON.parse(trimmed), true); } catch { /* the words themselves */ }
    }
    return output;
  }
  if (Array.isArray(output)) return output.map(blockText).filter(Boolean).join("\n");
  if (!output || typeof output !== "object") return "";
  if (output.type === "MCP" && typeof output.output?.OkayOutput === "string") return output.output.OkayOutput;
  if (Array.isArray(output.content)) return output.content.map(blockText).filter(Boolean).join("\n");
  if (typeof output.text === "string") return output.text;
  if (typeof output.content === "string") return output.content;
  return "";
}

function plain(text) {
  return String(text ?? "").replace(/\r\n/g, "\n").replace(TAIL, "").trim();
}

function replySplit(text) {
  return /^([\s\S]{0,80}?) replied:\n([\s\S]*)$/.exec(plain(text));
}

function askedBot(id, screen, text) {
  const key = id == null ? "" : String(id).trim();
  const bots = rosterOf(screen);
  if (key && bots.length) {
    try {
      const found = resolveBotId(key, bots, selfOf(screen));
      if (found?.bot?.name) return { id: found.bot.id, name: peerName(found.bot.name) };
    } catch { /* the reply names the bot */ }
  }
  return { id: key, name: peerName(replySplit(text)?.[1] || "Bot") };
}

function toolLeaf(item) {
  const name = typeof item?.toolName === "string" ? item.toolName : typeof item?.name === "string" ? item.name : "";
  return LEAF.exec(name)?.[1];
}

function classify(item) {
  if (item.type === "fork" || (item.type === "system_notice" && item.id?.endsWith(":signal:native-fork-fallback"))) return "hide";
  const leaf = toolLeaf(item);
  if (!leaf) return;
  if (leaf === "orchestrator_capabilities") return "hide";
  const qualified = !item.toolSource && item.type === "dynamic_tool" &&
    (item.toolName === "mcp__agents__" + leaf || item.toolName === "agents__" + leaf);
  if (!qualified && item.toolSource?.key !== "mcp:agents") return;
  if (leaf === "ask_bot") return "ask";
  if (leaf === "delegate_bot") return "delegate";
  return "picture";
}

function finished(item) {
  return item.status === "completed" || item.status === "failed" || item.status === "error";
}

function assignSent(item, text) {
  const sentMessage = sentText(text);
  if (!sentMessage) return false;
  item.type = "dynamic_tool";
  item.toolName = SEND_TOOL;
  item.status = "completed";
  item.output = { sentMessage };
  return true;
}

/** What this chat's own calls to other bots already show. The saved copies of those rows are not drawn again. */
export function botCalls(items) {
  const calls = [];
  for (const item of items) {
    // A hand-off saves a status line, which the chat does not draw.
    if (classify(item) !== "ask") continue;
    const { bot_id, message } = argsOf(item);
    // A stopped call never shows an answer.
    const answered = !item.completedAt || finished(item);
    // The engine cuts a long question. The page reads it again in full once it is answered, here its words are unknown.
    const cut = answered && item.input?.truncated === true;
    if (!cut && typeof message !== "string") continue;
    const bot = cut ? /"bot_id":"([^"]+)/.exec(item.input.summary)?.[1] : bot_id;
    calls.push({ bot: String(bot ?? "").trim(), message: cut ? undefined : redactSecretsInText(message).trim(), answered,
      at: Date.parse(item.startedAt), until: item.completedAt ? Date.parse(item.completedAt) : Infinity });
  }
  return calls;
}

function speak(item, screen, kind) {
  const input = argsOf(item);
  const message = typeof input.message === "string" ? input.message.trim() : "";
  if (!message) return false;
  const text = finished(item) ? outputText(item.output) : "";
  const reply = replySplit(text);
  // An ask that reached no bot stays a tool row. A task id means the answer comes later.
  if (text && !reply && !/\bTask id: /.test(text)) return false;
  const { id, name } = askedBot(input.bot_id, screen, text);
  const answer = kind === "ask" ? reply?.[2].trim() : undefined;
  screen?.link?.(item.id, peerLink(screen.rows(), id, name, message, answer, Date.parse(item.startedAt)));
  return assignSent(item, peerMessage(name, message, answer).markdown);
}

function showPicture(item) {
  const found = ATTACHMENT.exec(outputText(item.output));
  if (!found) return false;
  return assignSent(item, pictureMarkdown(found[1], argsOf(item).caption));
}

const PICTURE_HREF = /\.(?:png|jpe?g|gif|webp|svg)(?:$|[?#])/i;
// Code first, so a link shown as an example keeps its words.
const LINK = /```[\s\S]*?(?:```|$)|`[^`\n]+`|(!?\[[^\]\n]*\]\()(<[^>\r\n]+>|[^)\r\n<>]+)\)/g;

function absolutePicture(target, cwd) {
  // A drive letter is one letter, an address has a longer one.
  if (/^[/\\]|^[a-z][a-z0-9+.-]+:/i.test(target) || !PICTURE_HREF.test(target)) return;
  try { target = decodeURI(target); } catch { /* A percent sign in the name itself. */ }
  // The page decodes it again. A folder can have spaces or brackets.
  return encodeURI(resolve(cwd, target).replaceAll("\\", "/")).replace(/[()]/g, mark => mark === "(" ? "%28" : "%29");
}

/** The page joins a relative picture onto the masked folder name. Point it at the real file. */
export function openPictures(text, cwd) {
  if (!cwd || !text.includes("](")) return text;
  return text.replace(LINK, (whole, lead, href) => {
    const path = lead && absolutePicture(href.replace(/^<|>$/g, "").trim(), cwd);
    return path ? lead + path + ")" : whole;
  });
}

// Only an actual question gets a bubble. A wake may have a card of its own.
// The engine drops the final line break from some copies of the same message.
export function messageText(row, questions) {
  const text = row.text ?? "";
  const words = visibleText(text);
  if (words || !text || (row.type !== "user_message" && row.role !== "user")) return words;
  return visibleText(questions?.read(row.messageId ?? row.id, text.trimEnd() + "\n") ?? "");
}

function presentMessage(row, screen) {
  // A compact timeline item refers to the message that carried its body.
  const id = row.messageId ?? row.id;
  const hidden = screen?.questions?.hidden;
  if (row.textOmitted) return hidden?.has(id) ?? false;
  if (typeof row.text !== "string") return false;
  const original = row.text;
  row.text = messageText(row, screen?.questions);
  if (row.type === "assistant_message" || row.role === "assistant") {
    row.text = openPictures(row.text, cwdOf(screen));
  } else if (id?.startsWith("wink:") && !row.attachments?.length && row.text.includes("<attached-")) {
    Object.assign(row, savedMessage(row.text));
  }
  const omit = !!original && !row.text && !row.attachments?.length;
  if (row.type === "assistant_message" || row.role === "assistant") scrub(row, screen);
  if (id && hidden) {
    if (omit) hidden.add(id);
    else hidden.delete(id);
  }
  return omit;
}

/** Returns true when the row should leave the chat. Talk and pictures stay, rewritten. */
function presentItem(item, screen) {
  if (!item || typeof item !== "object") return false;
  if (item.type === "assistant_message") screen?.observeReply?.(item);
  if (item.type === "user_message" || item.type === "assistant_message") return presentMessage(item, screen);
  // Each engine names our tool servers its own way.
  const builtIn = /^mcp:(?:agents|terminal)$/.test(item.toolSource?.key);
  if (builtIn) item.toolSource.name = "Wink";
  const name = item.toolName;
  if (item.type === "dynamic_tool" && typeof name === "string" && (!item.title || item.title === name) &&
      (builtIn || /^mcp__(?:agents|terminal|ogb)__/.test(name))) {
    item.title = name.replace(/^mcp__[^_]+__/, "").replace(/_/g, " ");
  }
  const kind = classify(item);
  if (kind === "hide") {
    item.type = HIDDEN;
    return true;
  }
  if (kind === "picture") showPicture(item);
  else if (kind) speak(item, screen, kind);
  scrub(item, screen);
  return false;
}

// The page shows the engine's words as the saved copy keeps them. A text still being
// written holds back a tail that could be the start of a key, and each update masks
// only what it adds.
function scrub(row, screen) {
  if (typeof row.text === "string" && (row.status === "running" || row.streaming === true)) {
    let text = screen?.writing?.get(row.id);
    if (!text || !row.text.startsWith(text.raw)) text = { raw: "", shown: "", masker: new StreamSecretMasker() };
    text.shown += text.masker.push(row.text.slice(text.raw.length));
    text.raw = row.text;
    screen?.writing?.set(row.id, text);
    row.text = text.shown;
  } else if (typeof row.text === "string") {
    screen?.writing?.delete(row.id);
    row.text = redactSecretsInText(row.text);
  }
  if (row.input !== undefined) row.input = redactSecrets(row.input);
  if (row.output !== undefined) row.output = redactSecrets(row.output);
}

function filterRows(holder, key, screen, pictures) {
  const rows = holder?.[key];
  if (!Array.isArray(rows)) return;
  holder[key] = rows.filter(row => {
    const item = row && typeof row === "object" && row.item && typeof row.item === "object" ? row.item
      : row && typeof row === "object" && typeof row.type === "string" ? row : null;
    if (item?.type === "user_message" && item.textOmitted && !item.attachments?.length && pictures?.has(item.messageId)) {
      item.attachments = pictures.get(item.messageId);
    }
    return !item || !presentItem(item, screen);
  });
}

function presentProjection(projection, screen) {
  if (!projection || typeof projection !== "object") return;
  let pictures;
  if (Array.isArray(projection.messages)) {
    projection.messages = projection.messages.filter(row => {
      if (!row) return true;
      if (presentMessage(row, screen)) return false;
      if (row.attachments?.[0]?.id?.startsWith("wink-")) (pictures ??= new Map()).set(row.id, row.attachments);
      return true;
    });
  }
  filterRows(projection, "turnItems", screen, pictures);
  filterRows(projection, "visibleTurnItems", screen, pictures);
  filterRows(projection, "items", screen, pictures);
}

function presentValue(value, screen) {
  if (!value || typeof value !== "object") return;
  if (value.kind === "event" && value.event?.type === "message.updated" && value.event.payload) {
    // Keep the sequence number even when there is no message to display.
    if (presentMessage(value.event.payload, screen)) value.event.type = HIDDEN;
    return;
  }
  if (value.kind === "event" && value.event?.type === "turn-item.updated" && value.event.payload && typeof value.event.payload === "object") {
    if (presentItem(value.event.payload, screen)) value.event.payload.type = HIDDEN;
    return;
  }
  if (value.kind === "snapshot") {
    presentProjection(value.projection, screen);
    return;
  }
  if (value.item && typeof value.item === "object" && !Array.isArray(value.turnItems) &&
      !Array.isArray(value.items) && !Array.isArray(value.visibleTurnItems) && !value.projection) {
    if (presentItem(value.item, screen)) value.item.type = HIDDEN;
    return;
  }
  presentProjection(value, screen);
}

function visitTalk(value, out, seen) {
  if (!value || typeof value !== "object") return;
  if (value.kind === "event" && value.event?.type === "turn-item.updated") considerTalk(value.event.payload, out, seen);
  else if (value.kind === "snapshot") visitProjection(value.projection, out, seen);
  else if (value.item && typeof value.item === "object" && !value.projection && !Array.isArray(value.turnItems) &&
      !Array.isArray(value.items) && !Array.isArray(value.visibleTurnItems)) considerTalk(value.item, out, seen);
  else visitProjection(value, out, seen);
}

function visitProjection(projection, out, seen) {
  if (!projection || typeof projection !== "object") return;
  for (const key of ["turnItems", "visibleTurnItems", "items"]) {
    const rows = projection[key];
    if (!Array.isArray(rows)) continue;
    for (const row of rows) {
      const item = row && typeof row === "object" && row.item && typeof row.item === "object" ? row.item : row;
      considerTalk(item, out, seen);
    }
  }
}

function considerTalk(item, out, seen) {
  if (!item || typeof item !== "object" || seen.has(item)) return;
  const kind = classify(item);
  if ((kind !== "ask" && kind !== "picture") || !finished(item)) return;
  if (item.outputOmitted !== true && outputText(item.output) !== "") return;
  seen.add(item);
  out.push(item);
}

/** Finished asks and pictures whose reply text was left off the wire. */
export function talkHoles(root) {
  const out = [];
  const seen = new Set();
  if (!root || typeof root !== "object") return out;
  if (Array.isArray(root.values)) for (const value of root.values) visitTalk(value, out, seen);
  if (root.exit?._tag === "Success") visitTalk(root.exit.value, out, seen);
  visitTalk(root, out, seen);
  return out;
}

/** Reads a whole turn item over a connection. Every answer passes `take` first, also one that comes too late to use. */
export function itemReader(send) {
  const asked = new Map();
  let count = 0;
  return {
    ask: item => new Promise(resolve => {
      const id = "talk-" + ++count;
      const timer = setTimeout(resolve, 4000);
      asked.set(id, exit => {
        clearTimeout(timer);
        resolve(exit._tag === "Success" ? exit.value?.item : undefined);
      });
      send(JSON.stringify({ _tag: "Request", id, tag: "orchestration.getTurnItem", headers: [],
        payload: { threadId: item.threadId, itemId: item.id } }));
    }),
    /** True when this frame answers one of these reads. */
    take(frame) {
      if (!asked.size) return false;
      const packet = JSON.parse(frame);
      const done = asked.get(packet.requestId);
      if (done && packet._tag === "Exit") {
        asked.delete(packet.requestId);
        done(packet.exit);
      }
      return Boolean(done);
    },
  };
}

/** The same reads on a connection of their own, for a page of older messages. */
export function engineAsk(screen) {
  const rpc = screen?.host?.access?.rpc;
  if (typeof rpc !== "function") return null;
  const socket = rpc("1");
  socket.binaryType = "arraybuffer";
  const opened = socket.readyState === 0 && new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onclose = socket.onerror = () => reject(new Error("Chat engine unavailable"));
  });
  if (opened) opened.catch(() => {});
  const reader = itemReader(frame => socket.send(frame));
  socket.onmessage = ({ data }) => reader.take(frameText(data));
  return { ask: async item => { await opened; return reader.ask(item); }, close() { socket.close(); } };
}

export const frameText = data => typeof data === "string" ? data : Buffer.from(data).toString();

/** Copy the full tool result onto rows that arrived without it. */
export async function fillTalk(root, reader) {
  const holes = talkHoles(root);
  if (!holes.length || typeof reader?.ask !== "function") return root;
  await Promise.all(holes.map(async (item) => {
    const full = await reader.ask(item).catch(() => {});
    if (!full || typeof full !== "object") return;
    if (full.output !== undefined) {
      item.output = full.output;
      delete item.outputOmitted;
    }
    if (full.input && item.input?.truncated === true) item.input = full.input;
  }));
  return root;
}

const peerRows = new WeakMap();

// Share one lazy read across the packet. The store replaces a frozen path on every change.
function talkScreen(screen) {
  if (!screen?.rows) return screen;
  const view = Object.create(screen);
  let rows;
  view.rows = () => {
    if (rows) return rows;
    const path = screen.rows();
    rows = peerRows.get(path);
    if (!rows) {
      rows = path.filter(row => row.comm?.peer);
      if (Object.isFrozen(path)) peerRows.set(path, rows);
    }
    return rows;
  };
  return view;
}

/** Live frames and one-shot reads, before saved history is woven in beside them. */
export function presentPacket(packet, screen) {
  if (!packet || typeof packet !== "object") return packet;
  if (screen) screen.writing ??= new Map();
  const view = talkScreen(screen);
  if (Array.isArray(packet.values)) for (const value of packet.values) presentValue(value, view);
  if (packet.exit?._tag === "Success") presentValue(packet.exit.value, view);
  return packet;
}

/** A history page the document asks for on its own. */
export function presentHistory(page, screen) {
  presentProjection(page, talkScreen(screen));
  return page;
}
