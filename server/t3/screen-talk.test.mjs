import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { IMAGE_MAX_BYTES } from "../attachments.ts";
import { peerQuestions } from "./peer-questions.mjs";
import { linkScreen, peerLink } from "./screen-rows.mjs";
import { screenFiles } from "./screen-files.mjs";
import { screenSocket } from "./screen-socket.mjs";
import { engineAsk, fillTalk, openPictures, presentHistory, presentPacket } from "./screen-talk.mjs";

test("a photo sent through the saved box looks the same when its live reply opens", () => {
  const text = 'caption\n\n<attached-image path="uploads/one.png" />';
  const photo = { type: "user_message", messageId: "wink:picked", text, attachments: [] };
  const reply = { type: "assistant_message", text };
  const page = screen();
  for (const payload of [photo, reply]) {
    presentPacket({ values: [{ kind: "event", event: { type: "turn-item.updated", payload } }] }, page);
  }
  assert.equal(photo.text, "caption");
  assert.equal(photo.attachments[0].id, "wink-one-png");
  assert.equal(reply.text, text);
  const item = { type: "user_message", messageId: "wink:picked", textOmitted: true, attachments: [] };
  presentHistory({ messages: [{ id: "wink:picked", role: "user", text }], visibleTurnItems: [{ item }] }, page);
  assert.deepEqual(item.attachments, photo.attachments);
});

const TAIL = "\n\nThe user sees this reply in the chat, so add only your own take.";
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

function screen(cwd = "C:\\bots\\notebook") {
  return {
    current: () => ({ id: "self-bot-1", cwd }),
    roster: () => [
      { id: "self-bot-1", name: "Notebook" },
      { id: "grok-bot-1", name: "Grok" },
      { id: "pixel-bot-99", name: "Pixel" },
    ],
  };
}

function ask(overrides = {}) {
  return {
    id: "ask-1", type: "dynamic_tool", toolName: "mcp__agents__ask_bot",
    toolSource: { key: "mcp:agents", name: "agents", kind: "mcp" }, status: "completed",
    input: { bot_id: "grok-bot-1", message: "what is 12 times 12?" },
    output: [{ type: "text", text: "Grok replied:\n144" + TAIL }],
    ...overrides,
  };
}

test("only a reply with earlier messages keeps its fold when work steps are hidden", () => {
  const note = { type: "assistant_message", messageId: "one", phase: "commentary", text: "Opening the file.",
    runId: "first", status: "completed", rootNodeId: "root" };
  const answer = { ...note, messageId: "two", phase: "final_answer", text: "Done." };
  const tool = { type: "command_execution", runId: "first", status: "completed" };
  for (const [items, progress] of [
    [[note, tool, answer], true],
    [[tool, answer], false],
    [[note, note, tool], false],
    [[{ ...note, delivery: "async" }, answer], false],
    [[{ ...note, status: "cancelled" }, answer], false],
    [[{ ...note, runId: "other" }, answer], false],
  ]) {
    const page = {};
    linkScreen(page, new Map());
    for (const payload of items) {
      presentPacket({ values: [{ kind: "event", event: { type: "turn-item.updated", payload } }] }, page);
    }
    assert.equal(page.links.has("turn-fold:first"), progress);
    const history = {};
    linkScreen(history, new Map());
    presentHistory({ items: items.map(item => ({ item })) }, history);
    assert.equal(history.links.has("turn-fold:first"), progress);
  }
});

function sent(packet) {
  const value = packet.values?.[0] ?? packet.exit?.value;
  const item = value?.event?.payload ?? value?.item ?? value?.visibleTurnItems?.[0]?.item ?? value?.items?.[0]?.item ?? value;
  return item?.output?.sentMessage;
}

test("a running ask shows the question, and the answer is quoted without the hidden tail", () => {
  const running = ask({ status: "in_progress", output: undefined });
  presentPacket({ _tag: "Chunk", values: [{ kind: "event", sequence: 3, event: { type: "turn-item.updated", payload: running } }] }, screen());
  assert.equal(running.status, "completed");
  assert.equal(running.toolName, "mcp__t3-code__send_to_user");
  assert.equal(running.output.sentMessage, "**@Grok** what is 12 times 12?");

  const done = ask();
  presentPacket({ _tag: "Chunk", values: [{ kind: "event", sequence: 4, event: { type: "turn-item.updated", payload: done } }] }, screen());
  assert.equal(done.output.sentMessage, "**@Grok** what is 12 times 12?\n\n> 144");
  assert.equal(done.output.sentMessage.includes("The user sees"), false);
  assert.equal(done.output.sentMessage.includes("add only your own take"), false);
});

test("a qualified agents call still shows the exchange when the engine omits the source", () => {
  const item = ask({ toolSource: undefined, output: "Grok replied:\n144" + TAIL });
  presentHistory({ items: [{ item }] }, screen());
  assert.equal(item.output.sentMessage, "**@Grok** what is 12 times 12?\n\n> 144");

  const nested = ask({ toolName: "agents__ask_bot", toolSource: undefined,
    input: { variant: "UseTool", tool_name: "agents__ask_bot", tool_input: ask().input },
    output: { type: "MCP", server_name: "agents", tool_name: "ask_bot", output: { OkayOutput: "Grok replied:\n144" + TAIL } } });
  presentPacket({ values: [{ kind: "event", event: { type: "turn-item.updated", payload: nested } }] }, screen());
  assert.equal(nested.output.sentMessage, item.output.sentMessage);
});

test("a peer's question fills its own incoming bubble on arrival and reopen, never a private wake", () => {
  const text = "[wink:11111111-1111-4111-8111-111111111111]\n";
  const question = "@Notebook\n\nWhat is 12 times 12?";
  const sender = { botId: "notebook", name: "Notebook" };
  const page = { ...screen(), questions: peerQuestions(() => new Map(), () => undefined) };
  page.questions.remember(text, { peerSender: sender, transcriptText: "What is 12 times 12?" });
  const incoming = { type: "user_message", messageId: "peer", text };
  const wake = { ...incoming, messageId: "wake" };
  const typed = { ...incoming, text: text + "Hello" };
  const message = { id: "peer", role: "user", text: text.trimEnd() };
  const live = { ...incoming, text: text.trimEnd() };
  presentPacket({ values: [{ kind: "event", event: { type: "turn-item.updated", payload: live } }] }, page);
  assert.equal(live.text, question);

  const accepted = new Map([["run", { messageId: "peer", winkId: "sent" }], ["other", { messageId: "wake", winkId: "internal" }]]);
  const saved = id => id === "sent" ? { role: "user", from: sender, text: question } : { role: "user", text: "private" };
  page.questions = peerQuestions(() => accepted, saved);
  const pageRows = { items: [incoming, wake, typed], messages: [message, { ...message, id: "wake" }] };
  presentHistory(pageRows, page);
  assert.equal(incoming.text, question);
  assert.equal(message.text, question);
  assert.deepEqual(pageRows.items, [incoming, typed]);
  assert.deepEqual(pageRows.messages, [message]);
  assert.equal(typed.text, "Hello");
});

test("a compact timeline skips a private start but keeps a picture without a caption", () => {
  const page = { questions: peerQuestions(() => new Map(), () => undefined) };
  const text = "[wink:11111111-1111-4111-8111-111111111111]";
  const messages = [{ id: "wake", role: "user", text },
    { id: "photo", role: "user", text: text + "\n", attachments: [{ name: "image.png" }] }];
  const items = messages.map(m => ({ item: { type: "user_message", messageId: m.id, textOmitted: true } }));
  const history = presentHistory({ messages, items }, page);
  assert.deepEqual(history.messages, [{ ...messages[1], text: "" }]);
  assert.deepEqual(history.items, [items[1]]);
});

test("a queued delegation shows the question only", () => {
  const item = ask({
    toolName: "agents.delegate_bot", status: "completed",
    output: { content: [{ type: "text", text: "Delegation queued. Task id: abc. It sends when this turn ends, so read the outcome in a later turn." }] },
  });
  presentPacket({ _tag: "Chunk", values: [{ kind: "event", sequence: 1, event: { type: "turn-item.updated", payload: item } }] }, screen());
  assert.equal(item.output.sentMessage, "**@Grok** what is 12 times 12?");
  assert.equal(item.output.sentMessage.includes("Task id"), false);
  assert.equal(item.output.sentMessage.includes("The user sees"), false);
});

test("tool names match the agents source, and a lookalike stays a work row", () => {
  const page = screen();
  for (const toolName of ["mcp__agents__ask_bot", "agents.ask_bot", "custom.ask_bot"]) {
    const item = ask({ toolName, input: { arguments: { bot_id: "pixel-bo", message: "sketch it" } }, output: "Pixel replied:\nready" + TAIL });
    presentPacket({ _tag: "Exit", exit: { _tag: "Success", value: { item } } }, page);
    assert.equal(item.output.sentMessage, "**@Pixel** sketch it\n\n> ready", toolName);
  }
  const stranger = ask({ toolSource: { key: "mcp:other" } });
  const before = stranger.output;
  presentPacket({ _tag: "Chunk", values: [{ kind: "event", sequence: 1, event: { type: "turn-item.updated", payload: stranger } }] }, page);
  assert.equal(stranger.toolName, "mcp__agents__ask_bot");
  assert.deepEqual(stranger.output, before);
  const named = ask({ toolName: "ask_bot", toolSource: undefined, output: "Grok replied:\n144" });
  presentPacket({ _tag: "Chunk", values: [{ kind: "event", sequence: 2, event: { type: "turn-item.updated", payload: named } }] }, page);
  assert.equal(named.toolName, "ask_bot");
  const other = ask({ toolName: "agents__other.ask_bot", toolSource: undefined });
  presentHistory({ items: [other] }, page);
  assert.equal(other.toolName, "agents__other.ask_bot");
});

test("a failed ask still quotes the reply and drops the tail", () => {
  const item = ask({
    status: "failed",
    output: "Grok replied:\nline one\nline two" + TAIL,
  });
  presentPacket({ _tag: "Chunk", values: [{ kind: "event", sequence: 1, event: { type: "turn-item.updated", payload: item } }] }, screen());
  assert.equal(item.output.sentMessage, "**@Grok** what is 12 times 12?\n\n> line one\n> line two");
});

test("an ask that reached no bot stays a work row, and one that takes long shows only the question", () => {
  const show = overrides => {
    const item = ask(overrides);
    presentPacket({ _tag: "Chunk", values: [{ kind: "event", sequence: 1, event: { type: "turn-item.updated", payload: item } }] }, screen());
    return item;
  };
  for (const output of ["Error: unknown bot id; use the full id from list_bots", "Couldn't reach that bot: offline",
    "That bot is busy right now — try again after it finishes."]) {
    const item = show({ output });
    assert.equal(item.toolName, "mcp__agents__ask_bot");
    assert.equal(item.output, output);
  }
  const late = show({ output: "@Grok is still working (over 4 minutes). Task id: 1f0c. Collect the reply with wait_delegation; do not ask again." });
  assert.equal(late.output.sentMessage, "**@Grok** what is 12 times 12?");
});

test("a reply longer than the page takes says that it goes on", () => {
  const item = ask({ output: "Grok replied:\n" + "long ".repeat(2000) });
  presentPacket({ _tag: "Exit", exit: { _tag: "Success", value: { item } } }, screen());
  assert.equal(item.output.sentMessage.length, 4000);
  assert.ok(item.output.sentMessage.endsWith("…"));
});

test("work rows show plain words for built-in tools and keep their original calls", () => {
  const toolName = "mcp__agents__pin_goal";
  const live = ask({ toolName, title: toolName, toolSource: undefined, status: "in_progress" });
  presentPacket({ values: [{ kind: "event", event: { type: "turn-item.updated", payload: live } }] }, screen());
  assert.equal(live.title, "pin goal");
  assert.equal(live.toolName, toolName);

  const saved = ask({ toolName });
  const named = ask({ toolName, title: "Save the sprint" });
  const other = ask({ toolName: "mcp__other__pin_goal", toolSource: { key: "mcp:other" } });
  presentHistory({ items: [saved, named, other] }, screen());
  assert.equal(saved.title, "pin goal");
  assert.equal(named.title, "Save the sprint");
  assert.equal(other.title, undefined);
});

test("every engine's row for our own tools says Wink", () => {
  const row = (key, name) => {
    const item = ask({ toolName: "list_bots", toolSource: { key, name, kind: "integration" } });
    presentPacket({ _tag: "Exit", exit: { _tag: "Success", value: { item } } }, screen());
    return item.toolSource.name;
  };
  assert.deepEqual([row("mcp:agents", "opengrokbot-agents"), row("mcp:terminal", "terminal"), row("mcp:gmail", "Gmail")], ["Wink", "Wink", "Gmail"]);
});

test("an empty question stays a work row", () => {
  const item = ask({ input: { bot_id: "grok-bot-1", message: "  " }, status: "in_progress" });
  presentPacket({ _tag: "Chunk", values: [{ kind: "event", sequence: 1, event: { type: "turn-item.updated", payload: item } }] }, screen());
  assert.equal(item.toolName, "mcp__agents__ask_bot");
  assert.equal(item.status, "in_progress");
});

test("two shown pictures stay in order, with captions, and a picture still being made stays a work row", () => {
  const first = ask({
    id: "pic-1", toolName: "mcp__agents__show_image", status: "completed",
    input: { path: "C:/bots/notebook/one.png", caption: "First hill" },
    output: [{ type: "text", text: "Showed the image in chat. URL: /api/attachments/one.png" }],
  });
  const second = ask({
    id: "pic-2", toolName: "agents.generate_image", status: "completed",
    input: { prompt: "a second hill", caption: "Second hill" },
    output: "Saved the image to C:/bots/notebook/two.png. Showed it in chat. URL: /api/attachments/two.png",
  });
  const pending = ask({
    id: "pic-3", toolName: "show_image", status: "in_progress", input: { path: "C:/bots/notebook/three.png", caption: "Later" }, output: undefined,
  });
  const hidden = ask({ id: "cap", toolName: "mcp__t3-code__orchestrator_capabilities", toolSource: undefined, output: "Got orchestration capabilities" });
  const projection = { visibleTurnItems: [first, second, pending, hidden].map((item, position) => ({ position, item })) };
  presentPacket({ _tag: "Chunk", values: [{ kind: "snapshot", snapshotSequence: 2, projection }] }, screen());
  assert.deepEqual(projection.visibleTurnItems.map(row => row.item.output?.sentMessage ?? row.item.id), [
    "![First hill](/api/attachments/one.png)\n\nFirst hill",
    "![Second hill](/api/attachments/two.png)\n\nSecond hill",
    "pic-3",
  ]);
  assert.equal(JSON.stringify(projection).includes("orchestration"), false);
  assert.equal(pending.toolName, "show_image");
});

test("a capabilities row is hidden live and dropped from a history page", () => {
  const live = ask({ toolName: "orchestrator_capabilities", toolSource: undefined, output: "Got orchestration capabilities" });
  const packet = { _tag: "Chunk", values: [{ kind: "event", sequence: 9, event: { type: "turn-item.updated", payload: live } }] };
  presentPacket(packet, screen());
  assert.equal(live.type, "wink_hidden");
  assert.equal(packet.values.length, 1);
  const fetched = ask({ toolName: "mcp__t3__orchestrator_capabilities", toolSource: undefined });
  presentPacket({ _tag: "Exit", exit: { _tag: "Success", value: { item: fetched } } }, screen());
  assert.equal(fetched.type, "wink_hidden");
  const page = { items: [{ position: 0, item: ask() }, { position: 1, item: ask({ toolName: "orchestrator_capabilities", toolSource: undefined }) }] };
  presentHistory(page, screen());
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0].item.output.sentMessage, "**@Grok** what is 12 times 12?\n\n> 144");
});

test("a reply's own pictures use a real path, and a person's message is left alone", () => {
  const cwd = "C:\\bots\\notebook";
  const absolute = resolve(cwd, "shot.png").replaceAll("\\", "/");
  const text = "See ![shot](shot.png) and ![web](https://example.com/a.png) and ![saved](/api/attachments/shot.png) and ![abs](C:/bots/notebook/other.png)";
  const item = { type: "assistant_message", text };
  const user = { role: "user", text: "![shot](shot.png)" };
  presentPacket({ _tag: "Chunk", values: [{ kind: "snapshot", projection: { messages: [item, user], visibleTurnItems: [{ item }] } }] }, screen(cwd));
  const expected = text.replace("![shot](shot.png)", `![shot](${absolute})`);
  assert.equal(item.text, expected);
  assert.equal(user.text, "![shot](shot.png)");
  assert.equal(openPictures(item.text, cwd), expected);
  const drawing = resolve(cwd, "chart.svg").replaceAll("\\", "/");
  assert.equal(openPictures("![chart](chart.svg)\n\n[chart.svg](./chart.svg) and [notes.txt](notes.txt)", cwd),
    `![chart](${drawing})\n\n[chart.svg](${drawing}) and [notes.txt](notes.txt)`);
});

test("a picture link opens from a folder with spaces or brackets, and a link in code keeps its words", () => {
  const cwd = resolve("/My Drive (work)");
  const at = name => encodeURI(resolve(cwd, name).replaceAll("\\", "/")).replaceAll("(", "%28").replaceAll(")", "%29");
  assert.equal(openPictures("![a](shot.png) ![b](<그림 1.png>) ![c](my%20shot.png) ![d](my shot.png)", cwd),
    `![a](${at("shot.png")}) ![b](${at("그림 1.png")}) ![c](${at("my shot.png")}) ![d](${at("my shot.png")})`);
  const code = "`![a](shot.png)` and\n```md\n![a](shot.png)\n```\n```md\n![still typing](shot.png)";
  assert.equal(openPictures(code, cwd), code);
});

test("an earlier conversation keeps its messages and unrelated notices without old navigation", () => {
  const rows = () => [
    { item: { type: "user_message", text: "First question" } },
    { item: { type: "assistant_message", text: "First answer" } },
    { item: { type: "fork", source: { type: "run", threadId: "earlier" } } },
    { item: { type: "user_message", text: "Next question" } },
    { item: { type: "system_notice", id: "turn-item:run:1:signal:native-fork-fallback" } },
    { item: { type: "system_notice", id: "turn-item:run:1:signal:other", message: "Still working" } },
  ];
  const projection = { visibleTurnItems: rows() };
  const page = { items: rows() };
  presentPacket({ _tag: "Chunk", values: [{ kind: "snapshot", projection }] }, screen());
  presentHistory(page, screen());
  for (const items of [projection.visibleTurnItems, page.items]) {
    assert.deepEqual(items.map(({ item }) => item.text ?? item.message), ["First question", "First answer", "Next question", "Still working"]);
  }
});

test("a search result and a shell snapshot are not rewritten", () => {
  const found = { snapshotSequence: 2, totalMatches: 1, activeIndex: 0, navigation: [], match: null };
  const shell = { kind: "snapshot", snapshot: { projects: [{ id: "project" }] } };
  presentPacket({ _tag: "Chunk", values: [found, shell, null] }, screen());
  assert.equal(found.totalMatches, 1);
  assert.deepEqual(shell.snapshot.projects, [{ id: "project" }]);
});

test("a live ask reaches the page as the question and the answer", async () => {
  const replies = [];
  const res = Object.assign(new EventEmitter(), { end() {}, write(line) { replies.push(JSON.parse(line.slice(5))); } });
  const socket = { send() {}, close() {}, closed: false };
  const page = { ...screen(), host: { origin: "http://127.0.0.1:8799", access: { rpc: () => socket } },
    t3ThreadId: "native", projectId: "project" };
  const channel = screenSocket(page, res, "?orchestrationProtocol=2", () => {});
  await channel.receive([JSON.stringify({ _tag: "Request", id: "1", tag: "orchestration.subscribeThread", payload: { threadId: "native" }, headers: [] })]);
  const item = ask();
  socket.onmessage({ data: JSON.stringify({ _tag: "Chunk", requestId: "1", values: [{ kind: "event", sequence: 4, event: { type: "turn-item.updated", threadId: "native", payload: item } }] }) });
  assert.equal(sent(replies[0]), "**@Grok** what is 12 times 12?\n\n> 144");
});

test("a finished ask and a shown picture recover the text the wire left off", async () => {
  const asked = ask({ threadId: "native", output: undefined, outputOmitted: true });
  const picture = ask({
    id: "pic-1", threadId: "native", toolName: "mcp__agents__show_image", output: undefined, outputOmitted: true,
    input: { path: "C:/bots/notebook/red.png", caption: "Red square" },
  });
  const running = ask({ id: "ask-run", status: "in_progress", output: undefined, outputOmitted: true });
  const queued = ask({ id: "del-1", toolName: "agents.delegate_bot", output: undefined, outputOmitted: true });
  const packet = { _tag: "Chunk", values: [asked, picture, running, queued].map((payload, sequence) => (
    { kind: "event", sequence, event: { type: "turn-item.updated", threadId: "native", payload } }
  )) };
  const looked = [];
  await fillTalk(packet, { ask: async (item) => {
    looked.push(item.id);
    if (item.id === "ask-1") return ask({ threadId: "native" });
    return { output: [{ type: "text", text: "Showed the image in chat. URL: /api/attachments/red.png" }] };
  }});
  assert.deepEqual(looked, ["ask-1", "pic-1"]);
  presentPacket(packet, screen());
  assert.equal(asked.output.sentMessage, "**@Grok** what is 12 times 12?\n\n> 144");
  assert.equal(asked.outputOmitted, undefined);
  assert.equal(asked.output.sentMessage.includes("The user sees"), false);
  assert.equal(picture.output.sentMessage, "![Red square](/api/attachments/red.png)\n\nRed square");
  assert.equal(running.output.sentMessage, "**@Grok** what is 12 times 12?");
  assert.equal(queued.output.sentMessage, "**@Grok** what is 12 times 12?");
  const full = ask();
  let called = false;
  await fillTalk({ values: [{ kind: "event", event: { type: "turn-item.updated", payload: full } }] }, { ask: async () => { called = true; return null; } });
  assert.equal(called, false);
});

test("a live ask whose output was left off still quotes the answer", async () => {
  const replies = [];
  let wrote;
  const written = new Promise(resolve => { wrote = resolve; });
  const res = Object.assign(new EventEmitter(), { end() {}, write(line) {
    const packet = JSON.parse(line.slice(5));
    replies.push(packet);
    if (packet._tag === "Chunk") wrote(packet);
  } });
  const frames = [];
  const socket = {
    send(raw) {
      const packet = JSON.parse(raw);
      frames.push(packet);
      if (packet.tag !== "orchestration.getTurnItem") return;
      const item = packet.payload.itemId === "pic-1"
        ? ask({
          id: "pic-1", threadId: "native", toolName: "mcp__agents__show_image",
          input: { path: "C:/bots/notebook/red.png", caption: "Red square" },
          output: [{ type: "text", text: "Showed the image in chat. URL: /api/attachments/red.png" }],
        })
        : ask({ threadId: "native" });
      queueMicrotask(() => socket.onmessage({ data: JSON.stringify({
        _tag: "Exit", requestId: packet.id, exit: { _tag: "Success", value: { item } },
      }) }));
    },
    close() {},
    closed: false,
  };
  const page = { ...screen(), host: { origin: "http://127.0.0.1:8799", access: { rpc: () => socket } },
    t3ThreadId: "native", projectId: "project" };
  const channel = screenSocket(page, res, "?orchestrationProtocol=2", () => {});
  await channel.receive([JSON.stringify({ _tag: "Request", id: "1", tag: "orchestration.subscribeThread", payload: { threadId: "native" }, headers: [] })]);
  const wire = ask({ threadId: "native", output: undefined, outputOmitted: true });
  const picture = ask({
    id: "pic-1", threadId: "native", toolName: "mcp__agents__show_image", output: undefined, outputOmitted: true,
    input: { path: "C:/bots/notebook/red.png", caption: "Red square" },
  });
  socket.onmessage({ data: JSON.stringify({ _tag: "Chunk", requestId: "1", values: [
    { kind: "event", sequence: 4, event: { type: "turn-item.updated", threadId: "native", payload: wire } },
    { kind: "event", sequence: 5, event: { type: "turn-item.updated", threadId: "native", payload: picture } },
  ] }) });
  const packet = await written;
  assert.deepEqual(frames.filter(frame => frame.tag === "orchestration.getTurnItem").map(frame => frame.payload), [
    { threadId: "native", itemId: "ask-1" },
    { threadId: "native", itemId: "pic-1" },
  ]);
  assert.equal(packet.values[0].event.payload.output.sentMessage, "**@Grok** what is 12 times 12?\n\n> 144");
  assert.equal(packet.values[1].event.payload.output.sentMessage, "![Red square](/api/attachments/red.png)\n\nRed square");
  assert.equal(JSON.stringify(packet).includes("The user sees"), false);
  assert.equal(replies.length, 1);
});

test("later updates wait for an answer that is being read, and one that comes too late is dropped", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const replies = [], reads = [];
  const res = Object.assign(new EventEmitter(), { end() {}, write(line) { replies.push(JSON.parse(line.slice(5))); } });
  const socket = { send(raw) { const packet = JSON.parse(raw); if (packet.tag === "orchestration.getTurnItem") reads.push(packet); }, close() {} };
  const page = { ...screen(), host: { origin: "http://127.0.0.1:8799", access: { rpc: () => socket } }, t3ThreadId: "native", projectId: "project" };
  let gone = false;
  const channel = screenSocket(page, res, "?orchestrationProtocol=2&ackWindow=4", () => { gone = true; });
  await channel.receive([JSON.stringify({ _tag: "Request", id: "1", tag: "orchestration.subscribeThread", payload: { threadId: "native" }, headers: [] })]);
  const update = (sequence, payload) => socket.onmessage({ data: JSON.stringify({ _tag: "Chunk", requestId: "1",
    values: [{ kind: "event", sequence, event: { type: "turn-item.updated", threadId: "native", payload } }] }) });
  const answer = read => socket.onmessage({ data: JSON.stringify({ _tag: "Exit", requestId: read.id,
    exit: { _tag: "Success", value: { item: ask({ threadId: "native" }) } } }) });
  const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
  const order = () => replies.map(packet => packet.values[0].sequence);

  update(1, ask({ threadId: "native", output: undefined, outputOmitted: true }));
  update(2, { type: "assistant_message", text: "done" });
  await settle();
  assert.deepEqual(order(), []);
  answer(reads[0]);
  await settle();
  assert.deepEqual(order(), [1, 2]);
  assert.equal(sent(replies[0]), "**@Grok** what is 12 times 12?\n\n> 144");

  update(3, ask({ threadId: "native", output: undefined, outputOmitted: true }));
  await settle();
  t.mock.timers.tick(4000);
  await settle();
  assert.deepEqual(order(), [1, 2, 3]);
  answer(reads[1]);
  update(4, { type: "assistant_message", text: "next" });
  assert.deepEqual(order(), [1, 2, 3, 4]);
  assert.equal(gone, false);
});

test("a page of older messages reads an answer only once its connection is open", async () => {
  const sentFrames = [];
  const socket = { readyState: 0, close() {}, send(raw) {
    if (this.readyState !== 1) throw new Error("Still connecting");
    sentFrames.push(JSON.parse(raw));
    queueMicrotask(() => socket.onmessage({ data: JSON.stringify({ _tag: "Exit", requestId: sentFrames.at(-1).id,
      exit: { _tag: "Success", value: { item: ask() } } }) }));
  } };
  const older = { items: [{ position: 0, item: ask({ output: undefined, outputOmitted: true }) }] };
  const reading = fillTalk(older, engineAsk({ host: { access: { rpc: () => socket } } }));
  socket.readyState = 1;
  socket.onopen();
  await reading;
  presentHistory(older, screen());
  assert.equal(older.items[0].item.output.sentMessage, "**@Grok** what is 12 times 12?\n\n> 144");
});

test("a history page reads the full reply on its own connection", async () => {
  const asked = [];
  let closed = false;
  const socket = {
    send(raw) {
      const packet = JSON.parse(raw);
      asked.push(packet);
      queueMicrotask(() => socket.onmessage({ data: JSON.stringify({
        _tag: "Exit", requestId: packet.id, exit: { _tag: "Success", value: { item: ask({ threadId: "native" }) } },
      }) }));
    },
    close() { closed = true; },
  };
  const page = { items: [{ position: 0, item: ask({ threadId: "native", output: undefined, outputOmitted: true }) }] };
  const reader = engineAsk({ host: { access: { rpc: () => socket } } });
  try { await fillTalk(page, reader); } finally { reader.close(); }
  presentHistory(page, screen());
  assert.equal(asked[0].tag, "orchestration.getTurnItem");
  assert.deepEqual(asked[0].payload, { threadId: "native", itemId: "ask-1" });
  assert.equal(page.items[0].item.output.sentMessage, "**@Grok** what is 12 times 12?\n\n> 144");
  assert.equal(page.items[0].item.output.sentMessage.includes("The user sees"), false);
  assert.equal(closed, true);
});

test("a picture the page asks for is served, and a file the old chat would refuse stays refused", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "chat-pictures-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const mine = join(root, "mine");
  const other = join(root, "other");
  await mkdir(mine);
  await mkdir(other);
  await writeFile(join(mine, "shot.png"), PNG);
  await writeFile(join(mine, "notes.txt"), "hello");
  await writeFile(join(mine, "fake.png"), "not a picture");
  await writeFile(join(other, "pic.png"), PNG);
  const huge = join(mine, "huge.png");
  const handle = await open(huge, "w");
  await handle.write(PNG);
  await handle.truncate(IMAGE_MAX_BYTES + 1);
  await handle.close();
  const media = { picture: name => name === "shot.png" ? { mime: "image/png", bytes: PNG } : null };
  const files = screenFiles({ t3ThreadId: "native", current: () => ({ cwd: mine }), media });
  const link = await files.project({ _tag: "media-file", threadId: "native", path: "/api/attachments/shot.png" });
  let body, type;
  await files.serve({ method: "GET" }, { writeHead(_status, headers) { type = headers["content-type"]; }, end(bytes) { body = bytes; } }, link.relativeUrl);
  assert.equal(type, "image/png");
  assert.deepEqual(body, PNG);
  const local = await files.project({ _tag: "media-file", threadId: "native", path: join(mine, "shot.png") });
  assert.match(local.relativeUrl, /^\/api\/assets\//);
  const notes = await files.project({ _tag: "workspace-file", threadId: "native", path: join(mine, "notes.txt") });
  assert.match(notes.relativeUrl, /^\/api\/assets\//);
  for (const path of [
    "/api/attachments/missing.png",
    "/api/attachments/../shot.png",
    "/api/secret",
    join(other, "pic.png"),
    join(mine, "..", "other", "pic.png"),
    join(mine, "notes.txt"),
    join(mine, "fake.png"),
    huge,
  ]) {
    await assert.rejects(() => files.project({ _tag: "media-file", threadId: "native", path }), path);
  }
});

test("only a spoken peer exchange links the question and its answer to their saved messages", () => {
  const page = screen();
  const peer = { withName: "Grok", withBotId: "grok-bot-1" };
  page.rows = () => [
    { id: "ask-row", kind: "activity", text: "what is 12 times 12?", comm: { ...peer, peer: "message" } },
    { id: "answer-row", kind: "activity", text: "144", comm: { ...peer, peer: "reply" } },
  ];
  page.link = (key, value) => links.set(key, value);
  const links = new Map();
  presentHistory({ items: [ask(), ask({ id: "failed", output: "Couldn't reach that bot" }),
    ask({ id: "other", toolSource: { key: "mcp:other" } })] }, page);
  assert.deepEqual([...links], [["ask-1", { id: "ask-row", peer: true, reply: "answer-row" }]]);
});

test("repeated peer replies stay with their questions, even when the earlier reply is closer", () => {
  const row = (id, text, at, taskId, withBotId = "bot") => ({ id, text, at,
    comm: { peer: text === "ok" ? "reply" : "message", withBotId, withName: "Peer", taskId } });
  const first = row("q1", "first?", 0), second = row("q2", "second?", 1100);
  const a = row("r1", "ok", 1000), b = row("r2", "ok", 4000);
  const link = rows => peerLink(rows, "bot", "Peer", "second?", "ok", 1100);
  assert.deepEqual(link([first, a, second, b]), { id: "q2", peer: true, reply: "r2" });
  assert.equal(link([first, a, second]).reply, undefined);
  assert.equal(link([first, second, a, b]).reply, undefined);
  assert.equal(link([second, row("other", "ok", 1200, undefined, "other")]).reply, undefined);
  second.comm.taskId = b.comm.taskId = "second";
  first.comm.taskId = a.comm.taskId = "first";
  assert.equal(link([first, second, a, b]).reply, "r2");
  assert.equal(link([first, second, a]).reply, undefined);
});

test("engine words reach the page scrubbed, live and on reopen, and a key split across two updates shows neither piece", async () => {
  const key = "sk-ant-api03-" + "A".repeat(40) + "B".repeat(40);
  const lines = [];
  const res = Object.assign(new EventEmitter(), { end() {}, write(line) { lines.push(line); } });
  const socket = { send() {}, close() {}, closed: false };
  const page = { ...screen(), host: { origin: "http://127.0.0.1:8799", access: { rpc: () => socket } },
    t3ThreadId: "native", projectId: "project" };
  const channel = screenSocket(page, res, "?orchestrationProtocol=2", () => {});
  await channel.receive([JSON.stringify({ _tag: "Request", id: "1", tag: "orchestration.subscribeThread", payload: { threadId: "native" }, headers: [] })]);
  const event = (sequence, type, payload) => ({ kind: "event", sequence, event: { type, threadId: "native", payload } });
  const answer = { id: "answer", type: "assistant_message", threadId: "native", status: "running", text: "The key is " + key.slice(0, 17) };
  const shell = { id: "shell", type: "command_execution", threadId: "native", status: "completed",
    input: "curl -H 'Authorization: Bearer " + key + "'", output: "printed " + key };
  const ask = { id: "ask", type: "dynamic_tool", threadId: "native", toolName: "mcp__notes__save", status: "completed",
    input: { note: "keep " + key }, output: [{ type: "text", text: "saved " + key }] };
  const send = values => socket.onmessage({ data: JSON.stringify({ _tag: "Chunk", requestId: "1", values }) });
  send([event(4, "turn-item.updated", answer)]);
  assert.equal(lines.join("").includes("The key is "), true);
  assert.equal(lines.join("").includes("sk-ant"), false);
  send([event(5, "turn-item.updated", { ...answer, status: "completed", text: "The key is " + key + "." }),
    event(6, "turn-item.updated", shell), event(7, "turn-item.updated", ask),
    event(8, "message.updated", { id: "said", role: "assistant", text: "Said " + key, streaming: false })]);
  const reopened = presentPacket({ _tag: "Chunk", values: [{ kind: "snapshot", snapshotSequence: 9, projection: {
    messages: [{ id: "again", role: "assistant", text: "Again " + key, streaming: false }],
    turnItems: [{ ...shell, id: "shell-2" }, { ...answer, id: "answer-2", status: "completed", text: key }] } }] }, page);
  const older = presentHistory({ items: [{ ...shell, id: "shell-3" }, { ...answer, id: "answer-3", status: "completed", text: key }] }, page);
  const shown = lines.join("") + JSON.stringify(reopened) + JSON.stringify(older);
  assert.equal(shown.includes("sk-ant"), false);
  assert.equal(shown.includes("A".repeat(16)), false);
  assert.equal(shown.match(/«redacted \d+ chars»/g).length, 13);
  assert.equal(shown.includes("The key is «redacted 93 chars»."), true);
});
