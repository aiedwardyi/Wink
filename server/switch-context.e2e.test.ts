import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { estimateContextTokens, MODEL_CONTEXT_FALLBACK } from "./context-compaction.ts";
import { mailboxGrant, mailboxSecretFor } from "./mailbox.ts";
import { redactSecretsInText } from "./redact.ts";
import { ENGINE_SUMMARY_PREFIX } from "./replies.ts";
import type { Message } from "./store.ts";
import { REPLY_MARKER } from "./turn-context.ts";
import { TYPED_VALUES_HEADER } from "./typed-values.ts";
import { waitForExit } from "./testing/cleanup.ts";
import { harnessFetch as fetch, spawnHarness } from "./testing/harness-auth.ts";
import { freePortBlock } from "./testing/ports.ts";
import { openSse, type SseRecorder } from "./testing/sse.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";

const server = fileURLToPath(new URL(".", import.meta.url));
const engineModels = { claude: "claude-fake", codex: "gpt-fake-default" } as const;
type Engine = keyof typeof engineModels;
const names = ["idle", "fit", "reports", "tool", "burst", "question", "short-answer", "long-answer", "image", "native", "crowded",
  "draft", "decisions", "outcome", "compare-claude", "compare-codex", "reverse-claude", "reverse-codex"] as const;
type Chat = typeof names[number];
const turns = 240;
const hours = 2;
const minute = 60_000;
const dial = "Keep the dial at its current size and in its current place.";
const theme = "Use the light theme for the default preview, including the settings page.";
const nuance = "Keep the site control. By finicky I mean its hit target is too narrow.";
const displaced = "I changed my mind. Leave the compact navigation visible on the small screen.";
const clarification = "Calling the site control finicky again. Please apply the change we discussed.";
const commentary = "I checked the north fixture first and set aside the amber sample.";
const earlierReply = "I will keep the original plain review title, sidebar section, help copy and footer after launch.";
const finalAnswer = "I will update the original plain review title, sidebar section, help copy and footer after launch.";
const question = "Which border should the preview use for the release?";
const answer = "Use the dotted border and leave the other settings as they are.";
const nativeQuestionRequest = "Ask me which release layout to use before continuing.";
const nativeQuestion = "Which release layout should the preview use?";
const oldImageDecision = "Use the first two reference images for the comparison.";
const recentImageDecision = "Use these two screenshots to check the focus ring.";
const longHead = "Keep every command in the review transcript below.";
const longEnd = "The last correction is to keep the bottom control and widen its target.";
const longText = [longHead, "Example review output. ".repeat(8500), longEnd].join("\n");
const draft = "Draft begins. " + "Previous copy. ".repeat(13_400) + "Draft ends.";
const restriction = "Never publish the preview outside our design team.";
const confirmation = "Confirmed that the staging project has no public access.";
const outcome = "Halt release due to pending signoff.";
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO2lZ1sAAAAASUVORK5CYII=", "base64");
const workerText = (name: string, repeats = 26) => `Worker report ${name}. ${"Checked the mock release against the saved fixture. ".repeat(repeats).trimEnd()}`;

// Mix numbered decisions with ordinary prose. Numbers can survive in the typed-values block.
const areas = ["settings", "profile", "main", "help", "review", "search"];
const elements = ["title", "footer", "preview", "border", "heading"];
function reviewLine(index: number) {
  if (index < 180 || index % 2) return `Keep review item ${index} in the work list until the release check is complete.`;
  const slot = (index - 180) / 2;
  return `Leave the ${elements[slot % elements.length]} visible on the ${areas[Math.floor(slot / elements.length)]} page during the review.`;
}

type ProviderInput = { type: string; text?: string };
type CodexCall = {
  method: string;
  params: {
    threadId?: string;
    input?: ProviderInput[];
    items?: Array<{ role: string; content?: ProviderInput[] }>;
    developerInstructions?: string;
  };
};
type RequestCapture = { prompt: string; history: string; system: string; images: number; fresh: boolean };
type BotFrame = { id: string; busy: boolean; pendingModelSelection?: { instanceId: string }; messages: Message[] };
type SendFields = { cardId?: string; answered?: string };
type ApiBody =
  | ({ text: string } & SendFields)
  | { modelSelection: { mode: "pinned"; instanceId: Engine; model: string } }
  | { requestId: string | undefined; behavior: "answer"; message: string };
type ClaudeDump = {
  argv: string[];
  systemPrompt: string;
  prompt: { message?: { content: string | ProviderInput[] } };
  mcpConfig: { mcpServers: { agents: { env: { OMB_COMMS_TOKEN: string } } } };
};

function fixture(name: Chat, images: readonly string[], now: number, sideFile: string) {
  const rows: Message[] = [];
  if (name.startsWith("compare-") || name.startsWith("reverse-")) return { activeLeafId: null, messages: rows };
  const add = (at: number, row: Omit<Message, "at" | "id" | "parentId">) => {
    rows.push({ ...row, at, id: `${name}-row-${rows.length}`, parentId: rows.at(-1)?.id ?? null });
  };
  if (name === "draft" || name === "decisions" || name === "outcome") {
    const start = now - 240 * minute;
    add(start, { role: "user", kind: "text", text: "Check the release preview." });
    if (name === "outcome") {
      add(now - 2 * minute, { role: "bot", kind: "note", origin: "worker",
        text: "[pane worker] Inspection started. " + "Checks are complete. ".repeat(320) + outcome });
      add(now - minute, { role: "user", kind: "text", text: "Hold the worker result until we finish the layout." });
    } else {
      add(start + 1, { role: "bot", kind: "compaction", compaction: {
        v: 1, summary: "The preview needs a release review.", coveredThroughId: rows[0]!.id, firstKeptId: null,
        contextWindow: MODEL_CONTEXT_FALLBACK, estimatedTokensBefore: 100, sourceMessageCount: 1,
      } });
      if (name === "draft") {
        add(now - minute, { role: "user", kind: "text", text: "Please check this paragraph." });
        add(now - minute + 1, { role: "bot", kind: "text", text: draft });
      } else {
        add(start + 2, { role: "user", kind: "text", text: "Notes about this review. ".repeat(30) + restriction });
        add(start + 3, { role: "bot", kind: "text", text: "Notes on the outcome. ".repeat(55) + confirmation });
        for (let i = 64; i > 0; i--) {
          add(now - i * minute, { role: "user", kind: "text", text: "Please check the placement on this example." });
          add(now - i * minute + 1, { role: "bot", kind: "text", text: "Checking the placement and sizing against the reference. ".repeat(9) });
        }
      }
    }
    return { activeLeafId: rows.at(-1)!.id, messages: rows };
  }
  const hasNotes = name === "tool" || name === "burst" || name === "reports";
  const decisions = new Map([[185, oldImageDecision], [213, dial], [214, theme], [215, nuance], [220, displaced], [238, recentImageDecision]]);
  for (let index = 0; index < turns; index++) {
    const at = now - ((turns - index) * 2 - 1) * minute;
    // Only the older, unscored values differ between the two model-summary image fixtures.
    const decision = name === "native" && index < 180
      ? `Keep the ${areas[index % 6]} ${elements[index % 5]} aligned with the old ${areas[Math.floor(index / 30)]} layout.`
      : decisions.get(index) ?? reviewLine(index);
    const tags = index === 185 ? images.slice(0, 2) : index === 238 ? images.slice(2, 4) : [];
    add(at, { role: "user", kind: "text", text: [decision, ...tags].join("\n") });
    if (index % 12 === 0) {
      add(at + 1, { role: "bot", kind: "text", text: `I recorded the status of review item ${index}.` });
      add(at + 2, { role: "bot", kind: "activity", tool: { name: "Read", ok: true } });
    }
    add(at + 3, { role: "bot", kind: "text", text: `Review item ${index} is in progress.` });
    if (hasNotes && index >= 225 && index < 239) {
      for (let note = 0; note < 4; note++) {
        add(at + 4 + note, { role: "bot", kind: "note", quiet: true, text: `[pane release] ${workerText(`archived-${index}-${note}`)}` });
      }
    }
  }
  if (name === "idle" || name === "fit" || name === "reports") {
    add(now - 1, { role: "bot", kind: "activity", tool: { name: "Write", ok: true, writes: [sideFile] } });
  }
  if (name === "native") {
    // Reopen a clipped summary that already covered the qualification and the first images.
    const firstKept = rows.indexOf(rows.filter((row) => row.role === "user")[216]!);
    add(now - 1, { role: "bot", kind: "compaction", compaction: {
      v: 1, summary: "The preview needs a release review.\n[summary trimmed to fit]",
      coveredThroughId: rows[firstKept - 1]!.id, firstKeptId: rows[firstKept]!.id,
      contextWindow: MODEL_CONTEXT_FALLBACK, estimatedTokensBefore: 12_000, sourceMessageCount: firstKept,
    } });
  }
  return { activeLeafId: rows.at(-1)!.id, messages: rows };
}

const authored = (rows: Message[], now: number) => rows.filter((row) =>
  row.role === "user" && row.kind === "text" && row.at >= now - hours * 60 * minute);
const captions = (rows: Message[], now: number) => authored(rows, now).map((row) => row.text!.split("\n")[0]!);
const words = (lines: readonly string[]) => lines.reduce((sum, line) => sum + (line.match(/\S+/g)?.length ?? 0), 0);
const percent = (kept: number, all: number) => all ? +(100 * kept / all).toFixed(2) : 0;
const tokens = (text: string) => text ? estimateContextTokens([{ text }]) : 0;

// Time the local work of a possible replay from the loaded rows. No disk, model, or provider prefill.
function quoteCost(rows: Message[], now: number, added: readonly string[]) {
  let quotes = "";
  const times = Array.from({ length: 25 }, () => {
    const start = performance.now();
    quotes = [
      ...authored(rows, now).map(({ id, at, text }) => `[${id} ${at}] ${redactSecretsInText(text!)}`),
      ...added.map((text, i) => `[send-${i} ${now}] ${redactSecretsInText(text)}`),
    ].join("\n");
    const size = tokens(quotes);
    return { size, ms: performance.now() - start };
  }).sort((a, b) => a.ms - b.ms);
  return { quotes, quoteTokens: times[0]!.size, projectionP95Ms: +times[23]!.ms.toFixed(3) };
}

function measure(label: string, received: RequestCapture, rows: Message[], now: number, added: readonly string[], liveReports: readonly string[], requestMs: number) {
  const wire = [received.history, received.prompt, received.system].join("\n");
  const replay = received.history || received.prompt.split(REPLY_MARKER)[0]!;
  const summaryAt = replay.indexOf("[Wink durable context summary]");
  const summaryAndTail = replay.slice(Math.max(0, summaryAt));
  // No scripted summary line starts with a turn label. Live notes follow the reply marker.
  const tailAt = summaryAndTail.search(/^User: /m);
  const tail = tailAt < 0 ? "" : summaryAndTail.slice(tailAt);
  const paneParts = [...tail.matchAll(/^User: \[(?:Pane note from [^\n]+\]\nWorker report |pane release [^\n]+\] …)[^\n]+/gm)];
  const tailBytes = Buffer.byteLength(tail);
  const paneBytes = paneParts.reduce((sum, [block]) => sum + Buffer.byteLength(block), 0);
  const decisions = [...captions(rows, now), ...added];
  expect(new Set(decisions).size).toBe(decisions.length);
  const kept = decisions.filter((line) => wire.includes(line));
  const missing = decisions.filter((line) => !kept.includes(line));
  expect(kept.includes(added.at(-1)!)).toBe(true);
  const { quotes, ...cost } = quoteCost(rows, now, added);
  expect(decisions.every((line) => quotes.includes(line))).toBe(true);
  const exactWords = words(kept);
  const totalWords = words(decisions);
  const summary = summaryAndTail.slice(0, tailAt < 0 ? undefined : tailAt);
  const valueLines = summary.split(TYPED_VALUES_HEADER)[1] ?? "";
  const metrics = {
    scenario: label, decisions: kept.length, totalDecisions: decisions.length,
    exactWords, totalWords, wordPercent: percent(exactWords, totalWords),
    missingPositions: decisions.flatMap((line, i) => missing.includes(line) ? [i] : []),
    currentWords: words(added.slice(-1)),
    values: kept.filter((line) => valueLines.includes(line)).length,
    trimmed: summary.match(/\[(?:summary trimmed to fit|earlier summary trimmed|shortened for model context[^\]]*|\d+ older lines left out)\]/g) ?? [],
    fallback: summary.includes("Model summary unavailable"), injected: Boolean(received.history),
    paneNotes: paneParts.length, tailUserTurns: [...tail.matchAll(/^User: /gm)].length - paneParts.length,
    tailBytes, paneBytes, panePercent: percent(paneBytes, tailBytes),
    liveReports: liveReports.filter((line) => wire.includes(line)).length,
    waiting: Number(wire.match(/\[\+(\d+) worker notes? waiting, next turn\]/)?.[1] ?? 0),
    historyTokens: tokens(replay), missingQuoteTokens: estimateContextTokens(missing.map((text) => ({ text }))),
    ...cost, wireTokens: tokens(wire), images: received.images, requestMs: Math.round(requestMs),
  };
  console.log(JSON.stringify(metrics));
  return { wire, replay, tail, summary, current: received.prompt.split(REPLY_MARKER).at(-1)!, ...metrics };
}

describe("provider switch replay", () => {
  let child: ChildProcess;
  let events: SseRecorder;
  let home: string;
  let base: string;
  let holds: string;
  let codexDump: string;
  let claudeDump: string;
  let imageTags: string[];
  let now: number;
  const chats = new Map<Chat, ReturnType<typeof fixture>>();

  const botId = (chat: Chat) => `release-${chat}`;
  const threadId = (chat: Chat) => `${botId(chat)}-thread`;
  const path = (chat: Chat) => `/api/bots/${botId(chat)}`;
  const api = async <T = never>(method: string, route: string, data?: ApiBody) => {
    const response = await fetch(base + route, {
      method,
      headers: data ? { "content-type": "application/json" } : undefined,
      body: data ? JSON.stringify(data) : undefined,
    });
    // SAFETY: The test owns the server and supplies the route's response type at each call site that reads it.
    return { status: response.status, body: await response.json() as T };
  };
  const bot = async (chat: Chat) =>
    (await api<{ bots: BotFrame[] }>("GET", "/api/bots")).body.bots.find((row) => row.id === botId(chat))!;
  const pickerMs: number[] = [];
  const firstTextMs: number[] = [];
  let serialCalls = 0;
  function firstText(chat: Chat, outgoing?: string) {
    const start = performance.now();
    const prior = new Set(events.frames);
    return events.until((frame) => !prior.has(frame) && frame.kind === "runtime" && frame.event?.threadId === threadId(chat) &&
      frame.event.turnId !== outgoing && ((frame.event.type === "content.delta" && frame.event.streamKind === "assistant_text" && frame.event.delta) ||
       (frame.event.type === "item.completed" && frame.event.itemType === "assistant_text")), 20_000)
      .then(() => firstTextMs.push(+(performance.now() - start).toFixed(2)));
  }
  const pick = async (chat: Chat, engine: Engine) => {
    const start = performance.now();
    const result = await api<{ bot: BotFrame }>("PATCH", path(chat), {
      modelSelection: { mode: "pinned", instanceId: engine, model: engineModels[engine] },
    });
    expect(result.status).toBe(200);
    pickerMs.push(performance.now() - start);
    return result.body.bot;
  };
  const send = async (chat: Chat, text: string, fields: SendFields = {}) => {
    const receipt = await api<{ queued?: boolean }>("POST", `${path(chat)}/messages`, { text, ...fields });
    expect(receipt.status).toBe(202);
    return receipt.body;
  };
  const report = async (chat: Chat, pane: string, text: string) => {
    const response = await fetch(`${base}/api/mailbox`, {
      method: "POST", body: JSON.stringify({ text, kind: "report" }),
      headers: {
        "content-type": "application/json", "x-orbit-pane": pane, "x-orbit-bot": botId(chat), "x-orbit-teacher": botId(chat),
        authorization: `Bearer ${mailboxGrant(mailboxSecretFor(join(home, "user-data")), pane, botId(chat), botId(chat))}`,
      },
    });
    expect(response.status).toBe(200);
    return z.object({ ok: z.literal(true), id: z.string() }).parse(await response.json()).id;
  };
  const idle = (chat: Chat) => vi.waitFor(async () => {
    expect((await bot(chat)).busy).toBe(false);
  }, { timeout: 20_000 });
  const log = <T>(file: string): T | undefined => {
    if (!existsSync(file)) return;
    try { return JSON.parse(readFileSync(file, "utf8")); } catch { return; }
  };
  function capture(engine: Engine, marker: string): RequestCapture | undefined {
    if (engine === "claude") {
      const dump = log<ClaudeDump>(claudeDump);
      const input = dump?.prompt?.message?.content;
      const prompt = Array.isArray(input) ? input.find((block) => block.type === "text")?.text : input;
      if (!prompt?.includes(marker)) return;
      return { prompt, history: "", system: dump!.systemPrompt, images: Array.isArray(input) ? input.filter((block) => block.type === "image").length : 0, fresh: !dump!.argv.includes("--resume") };
    }
    const calls = log<{ calls: CodexCall[] }>(codexDump)?.calls ?? [];
    const index = calls.findLastIndex(({ method, params }) => method === "turn/start" && params.input?.[0]?.text?.includes(marker) &&
      !params.input?.[0]?.text?.endsWith("\n</new_history>"));
    if (index < 0) return;
    const { params } = calls[index]!;
    const previous = calls.slice(0, index).findLast((call) => ["thread/inject_items", "turn/start"].includes(call.method) && call.params.threadId === params.threadId);
    const session = calls.slice(0, index).findLast(({ method }) => method === "thread/start" || method === "thread/resume");
    return {
      prompt: params.input![0]!.text!,
      history: previous?.method === "thread/inject_items" ? previous.params.items?.filter((item) => item.role !== "developer").map((item) => `${item.role === "user" ? "User" : "Assistant"}: ${item.content?.[0]?.text}`).join("\n") ?? "" : "",
      system: session?.params.developerInstructions ?? "", images: params.input!.filter((item) => /image/i.test(item.type)).length,
      fresh: session?.method === "thread/start" && !calls.slice(0, index).some(({ method }) => ["thread/resume", "turn/start"].includes(method)),
    };
  }
  const received = async (engine: Engine, marker: string, requireFresh = true) => {
    const input = await vi.waitFor(() => {
      const captured = capture(engine, marker);
      expect(captured, `${engine} did not receive "${marker}"`).toBeDefined();
      return captured!;
    }, { timeout: 20_000 });
    if (requireFresh) expect(input.fresh).toBe(true);
    return input;
  };
  const rows = (chat: Chat) => chats.get(chat)!.messages;
  const launch = async (chat: Chat, engine: Engine, text: string, added: readonly string[], fields: SendFields = {}) => {
    const dump = engine === "codex" ? codexDump : claudeDump;
    if (existsSync(dump)) unlinkSync(dump);
    const start = performance.now();
    const before = serialCalls;
    const first = firstText(chat);
    await send(chat, text, fields);
    const input = await received(engine, text.split("\n")[0]!);
    const result = measure(`${chat} to ${engine} #${added.length}`, input, rows(chat), now, added, [], performance.now() - start);
    await first;
    expect.soft(serialCalls - before, "summary calls during switch").toBe(0);
    await idle(chat);
    return result;
  };

  // Change only the length of the filler before the same exact quotes.
  const scriptSummary = (lines: number) => {
    writeFileSync(join(home, "summary.json"), JSON.stringify({
      body: [
        "The user wants the review of the release to continue.",
        ...Array.from({ length: lines }, (_, index) => `Release review note ${index}: the inspection is underway and the remaining checks are open.`),
      ].join("\n"),
      quotes: [...captions(rows("idle"), now), longEnd],
    }));
  };

  beforeAll(async () => {
    const port = await freePortBlock([0, 1]);
    base = `http://127.0.0.1:${port}`;
    home = createFixtureHome("wink-switch-replay-");
    holds = join(home, "holds");
    const data = join(home, ".orbit");
    const attachments = join(data, "attachments");
    mkdirSync(holds);
    mkdirSync(attachments, { recursive: true });
    mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(join(home, ".codex", "models_cache.json"), JSON.stringify({
      models: [{ slug: engineModels.codex, context_window: MODEL_CONTEXT_FALLBACK }],
    }));
    imageTags = Array.from({ length: 8 }, (_, index) => {
      const image = join(attachments, `reference-${index}.png`);
      writeFileSync(image, png);
      return `<attached-image path="${image}" />`;
    });
    now = Date.now();
    for (const name of names) {
      const workspace = join(data, "workspaces", botId(name));
      mkdirSync(join(workspace, "memory"), { recursive: true });
      writeFileSync(join(workspace, "MEMORY.md"), "Bot memory marker. Before release reviews read memory/layout.md.\n");
      writeFileSync(join(workspace, "memory", "layout.md"), "Layout side-file marker. Keep the saved spacing.\n");
      const sideFile = join(workspace, "release-notes.md");
      writeFileSync(sideFile, "Project side-file marker. Check the narrow hit target before release.\n");
      const history = fixture(name, imageTags, now, sideFile);
      chats.set(name, history);
      writeFileSync(join(data, `messages-${threadId(name)}.json`), JSON.stringify(history));
    }
    writeFileSync(join(data, "bots.json"), JSON.stringify(names.map((name) => {
      const instanceId = name === "question" || name === "image" || name.endsWith("-answer") || name.endsWith("-codex") ? "codex" : "claude";
      const selection = { instanceId, model: engineModels[instanceId], mode: "pinned" };
      return {
        id: botId(name), threadId: threadId(name), name: `Release ${name}`, title: "Release reviewer",
        notifications: false, color: "blue", unread: false, createdAt: now,
        modelSelection: selection, resumeCursors: {},
        tasks: [{ threadId: threadId(name), title: "Review", createdAt: now, resumeCursors: {}, lastInstanceId: instanceId, lastModel: selection.model }],
      };
    })));
    codexDump = join(home, "codex.json");
    claudeDump = join(home, "claude.json");
    const questionFile = join(home, "question.json");
    writeFileSync(questionFile, JSON.stringify({
      trigger: nativeQuestionRequest,
      questions: [{ id: "release-layout", question: nativeQuestion, options: [{ label: "Use the two-column layout." }] }],
    }));
    scriptSummary(285);
    writeFileSync(join(data, "config.json"), JSON.stringify({
      instances: {
        claude: {
          driver: "claudeAgent", config: { cli: join(server, "testing", "fake-claude-cli.ts") },
          environment: {
            FAKE_CLAUDE_DUMP: claudeDump, FAKE_CLAUDE_PROMPT_LOG: join(home, "claude-inputs.jsonl"),
            FAKE_CLAUDE_MODE: "bench-quiet", FAKE_CLAUDE_HOLD_DIR: holds, FAKE_CLAUDE_HOLD_TOOL: "1",
          },
        },
        codex: {
          driver: "codex", config: { cli: join(server, "testing", "fake-codex-app-server.ts") },
          environment: {
            FAKE_CODEX_DUMP: codexDump, FAKE_CODEX_MODE: "bench-quiet", FAKE_CODEX_SUMMARY_FILE: join(home, "summary.json"), FAKE_CODEX_QUESTION_FILE: questionFile,
            FAKE_CODEX_MESSAGES: JSON.stringify([
              { text: commentary, phase: "commentary" },
              { text: earlierReply, phase: "partial_answer" },
              { text: finalAnswer, phase: "final_answer" },
            ]),
          },
        },
      },
    }));
    child = spawnHarness(process.execPath, [join(server, "index.ts")], {
      cwd: join(server, ".."),
      env: {
        ...Object.fromEntries(["PATH", "PATHEXT", "SystemRoot", "SystemDrive", "windir", "ComSpec"]
          .flatMap((key) => process.env[key] ? [[key, process.env[key]]] : [])),
        HOME: home, USERPROFILE: home, APPDATA: join(home, "Roaming"), LOCALAPPDATA: join(home, "Local"),
        CODEX_HOME: join(home, ".codex"), CLAUDE_CONFIG_DIR: join(home, ".claude"),
        OMB_DATA_DIR: data, OMB_USER_DATA: join(home, "user-data"), OMB_PORT: String(port),
      },
    });
    for (const input of [child.stdout!, child.stderr!]) {
      createInterface({ input }).on("line", (line) => {
        if (line.startsWith("[summary] ") && line.includes('"phase":"compact"')) {
          serialCalls++;
          console.log(line);
        }
      });
    }
    let stderr = "";
    child.stderr!.on("data", (chunk) => { stderr += chunk.toString(); });
    await vi.waitFor(async () => {
      if (child.exitCode !== null) throw new Error(stderr);
      expect(await fetch(`${base}/api/health`).then((response) => response.ok, () => false)).toBe(true);
    }, { timeout: 20_000 });
    await vi.waitFor(async () => {
      const { body } = await api<{ instances: Array<{ instanceId: string; snapshot: { state: string } }> }>("GET", "/api/instances");
      for (const engine of Object.keys(engineModels)) {
        expect(body.instances.find((instance) => instance.instanceId === engine)?.snapshot.state).toBe("available");
      }
    }, { timeout: 20_000 });
    events = await openSse(`${base}/api/events`);
  }, 45_000);

  afterAll(async () => {
    events?.close();
    if (child) await waitForExit(child, { signal: "SIGTERM" });
    if (home) removeTestData(home);
    console.log(JSON.stringify({ firstTextMs, pickerMs: pickerMs.map((ms) => Number(ms.toFixed(2))) }));
  });

  it.each([
    ["draft", "Please revise the last paragraph of your draft."],
    ["decisions", "Please continue the review."],
    ["outcome", "Based on the last worker report, is it safe to ship?"],
  ] as const)("keeps prior work across a switch (%s)", async (chat, request) => {
    await pick(chat, "codex");
    await send(chat, request);
    const { history, prompt } = await received("codex", request);
    await idle(chat);
    const input = history + prompt;
    expect(tokens(input)).toBeLessThan(MODEL_CONTEXT_FALLBACK * 0.75);
    if (chat === "draft") expect(input.includes(draft)).toBe(true);
    if (chat === "decisions") {
      expect.soft(input.includes(restriction)).toBe(true);
      expect(input.includes(confirmation)).toBe(true);
    }
    if (chat === "outcome") {
      expect(input).toContain("Inspection started.");
      expect(input).toContain(outcome);
      expect(input).toContain("Full worker note in chat row outcome-row-1");
      expect(input).not.toContain("Checks are complete. ".repeat(320));
    }
  }, 45_000);

  it.each([
    ["compare-claude", "claude", "codex"], ["compare-codex", "codex", "claude"],
    ["reverse-claude", "claude", "codex"], ["reverse-codex", "codex", "claude"],
  ] as const)("compares both delivered worker reports after switching (%s)", async (chat, from, to) => {
    const warning = "Compliance review. " + outcome;
    const layout = "Layout review. " + "Checks are complete. ".repeat(320) + "Spacing is correct.";
    const reverse = chat.startsWith("reverse-");
    const ids = new Map<string, string>();
    const reports = [["compliance", warning], ["layout", layout]] as const;
    for (const [pane, text] of reverse ? reports.toReversed() : reports) ids.set(pane, await report(chat, pane, text));
    const hold = `${from}: Hold both results until I ask for a comparison.`;
    await send(chat, hold);
    const first = await received(from, hold);
    await idle(chat);
    expect(first.prompt).toContain(warning);
    expect(first.prompt).toContain(layout);
    const stored = (await bot(chat)).messages;
    for (const id of ids.values()) expect(stored.some((row) => row.kind === "note" && row.id === id)).toBe(true);
    await pick(chat, to);
    const compare = `${to}: Compare the compliance and layout worker reports. Is it safe to ship?`;
    await send(chat, compare);
    const { history, prompt } = await received(to, compare);
    await idle(chat);
    const input = history + prompt;
    expect(input.includes(warning)).toBe(true);
    expect(input).toContain("Spacing is correct.");
    expect(input.indexOf(warning) > input.indexOf("Spacing is correct.")).toBe(reverse);
    expect(input).toContain(`Full worker note in chat row ${ids.get("layout")} from pane layout`);
    expect(input).toContain(`search_my_chats("worker-note:${ids.get("layout")}")`);
    const token = to === "claude" ? log<ClaudeDump>(claudeDump)!.mcpConfig.mcpServers.agents.env.OMB_COMMS_TOKEN
      : log<{ env: Record<string, string> }>(codexDump)!.env.WINK_MCP_AGENTS_OMB_COMMS_TOKEN;
    const result = await fetch(base + "/api/internal/my-chats", {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ query: `worker-note:${ids.get("layout")}` }),
    });
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({ text: expect.stringContaining(layout) });
  }, 45_000);

  it("keeps the same decisions when the helper response fits", async () => {
    scriptSummary(210);
    try {
      await pick("fit", "codex");
      const first = await launch("fit", "codex", clarification, [clarification]);
      expect.soft(first.wire.split(clarification).length).toBe(2);
      expect(first.injected).toBe(true);
      expect(first.decisions).toBe(first.totalDecisions);
      for (const line of [dial, theme, nuance]) expect(first.wire.includes(line)).toBe(true);
      expect(first.trimmed).not.toContain("[summary trimmed to fit]");
    } finally {
      scriptSummary(285);
    }
  }, 45_000);

  it("captures an idle handoff and two round trips", async () => {
    await pick("idle", "codex");
    const first = await launch("idle", "codex", clarification, [clarification]);
    expect.soft(first.wire.split(clarification).length).toBe(2);
    expect.soft(first.decisions).toBe(first.totalDecisions);
    expect.soft(first.tailUserTurns).toBeGreaterThanOrEqual(24);
    expect(first.tail.includes(displaced)).toBe(true);
    expect.soft(first.wire.includes("Session-start reads already ran"), "startup claim").toBe(false);
    expect.soft(first.wire.includes("joining this conversation"), "handoff during compaction").toBe(true);
    expect.soft(first.wire.includes("Wink memory supplies file references.")).toBe(true);
    expect(first.wire.includes("Bot memory marker. Before release reviews read memory/layout.md.")).toBe(true);
    expect(first.wire.includes("Layout side-file marker")).toBe(false);
    expect(first.wire.includes("release-notes.md")).toBe(true);
    expect(first.wire.includes("Project side-file marker")).toBe(false);
    for (const line of [dial, theme, nuance]) expect.soft(first.wire.includes(line), line).toBe(true);
    const stored = (await bot("idle")).messages.findLast((row) => row.text === commentary);
    expect.soft(stored).toMatchObject({ text: commentary, replySource: "commentary" });
    expect.soft(stored?.summarized).toBeUndefined();
    const partial = (await bot("idle")).messages.findLast((row) => row.text === earlierReply);
    expect.soft(partial).toMatchObject({ text: earlierReply, replySource: "partial_answer" });
    expect.soft(partial?.restated).toBeUndefined();
    expect.soft(partial?.summarized).toBeFalsy();
    const decisions: string[] = [clarification];
    for (const [index, engine] of (["claude", "codex", "claude", "codex"] as const).entries()) {
      await pick("idle", engine);
      const text = `Keep the current release review open during exchange ${index + 1}.`;
      decisions.push(text);
      const result = await launch("idle", engine, text, decisions);
      expect(decisions.every((line) => result.wire.includes(line))).toBe(true);
      expect.soft(result.decisions).toBe(result.totalDecisions);
      if (index === 0) {
        expect.soft(result.wire.includes(ENGINE_SUMMARY_PREFIX + commentary), "raw commentary").toBe(false);
        expect(result.wire.includes(commentary)).toBe(true);
        expect.soft(result.wire.includes(earlierReply), "changed partial reply").toBe(true);
        expect(result.wire.includes(finalAnswer)).toBe(true);
        expect(result.wire.includes("Session-start reads already ran")).toBe(false);
      }
    }
  }, 60_000);

  it("keeps the recent requests ahead of archived worker reports", async () => {
    await pick("reports", "codex");
    const first = await launch("reports", "codex", clarification, [clarification]);
    expect.soft(first.wire.split(clarification).length).toBe(2);
    expect.soft(first.decisions).toBe(first.totalDecisions);
    expect.soft(first.wire.includes(displaced)).toBe(true);
    expect.soft(first.paneNotes).toBe(56);
    expect.soft(first.paneBytes).toBeLessThanOrEqual(6_000);
    expect.soft(first.tailUserTurns).toBeGreaterThanOrEqual(24);
  }, 45_000);

  it.each(["tool", "burst"] as const)("switches during Read with a queued correction and live reports (%s)", async (chat) => {
    const burst = chat === "burst";
    const gate = `read-${chat}`;
    const running = `Please check the release file. hold:${gate}`;
    await send(chat, running);
    try {
      const read = await events.until((frame) => frame.kind === "runtime" && frame.event?.threadId === threadId(chat) &&
        frame.event.type === "item.started" && frame.event.itemType === "tool", 15_000);
      expect(await pick(chat, "codex")).toMatchObject({ busy: true, pendingModelSelection: { instanceId: "codex" } });
      const queued = `Leave the filter enabled after the ${chat} check and keep the more recent release label.`;
      expect(await send(chat, queued)).toMatchObject({ queued: true });
      const liveReports = await Promise.all(Array.from({ length: burst ? 24 : 12 }, async (_, index) => {
        const pane = `release-worker-${index}`;
        const text = workerText(`live-${index}`, burst ? 124 : 26);
        await report(chat, pane, text);
        return text;
      }));
      expect(capture("codex", queued)).toBeUndefined();
      const before = serialCalls;
      const first = firstText(chat, read.event.turnId);
      const release = performance.now();
      writeFileSync(join(holds, gate), "");
      const completed = await events.until((frame) => frame.kind === "runtime" && frame.event?.threadId === threadId(chat) &&
        frame.event.type === "item.completed" && frame.event.itemId === read.event.itemId);
      expect(completed.event).toMatchObject({ turnId: read.event.turnId, provider: "claudeAgent", ok: true });
      const input = await received("codex", queued);
      const result = measure(`${chat} to codex`, input, rows(chat), now, [running, queued], liveReports, performance.now() - release);
      expect(input.prompt.endsWith(queued)).toBe(true);
      const outgoing = readFileSync(join(home, "claude-inputs.jsonl"), "utf8");
      expect(outgoing.includes(running)).toBe(true);
      expect(outgoing.includes(queued)).toBe(false);
      expect.soft(outgoing.match(/Worker report live-\d+\./g) ?? []).toEqual([]);
      await first;
      expect.soft(serialCalls - before, "summary calls during switch").toBe(0);
      await idle(chat);
      expect.soft(result.decisions).toBe(result.totalDecisions);
      expect.soft(result.wire.split(queued).length).toBe(2);
      if (!burst) {
        expect(result.replay.includes(running)).toBe(true);
        expect.soft(result.paneBytes).toBeLessThanOrEqual(6_000);
        expect(result.liveReports).toBe(liveReports.length);
        for (const line of liveReports) expect(result.wire.split(line).length).toBe(2);
        return;
      }
      const held = liveReports.filter((line) => !result.wire.includes(line));
      expect(result.waiting).toBeGreaterThan(0);
      expect(held).toHaveLength(result.waiting);
      const stored = (await bot(chat)).messages;
      expect(held.every((line) => stored.some((row) => row.kind === "note" && row.text?.includes(line)))).toBe(true);
      const next = "Include the waiting reports in this review.";
      await send(chat, next);
      const followup = await received("codex", next, false);
      expect(followup.fresh).toBe(false);
      const delivered = held.filter((line) => [followup.history, followup.prompt, followup.system].some((part) => part.includes(line)));
      console.log(JSON.stringify({ waiting: held.length, nextTurn: delivered.length, fresh: followup.fresh }));
      expect(result.liveReports).toBe(18);
      expect(delivered.length).toBe(6);
      // Failed resume may replay previously accepted rows as history. Only the six belong in the live batch.
      const live = followup.prompt.split(REPLY_MARKER).at(-1)!;
      const reports = (text: string) => text.match(/Worker report live-\d+\./g) ?? [];
      expect([...reports(result.current), ...reports(live)]).toEqual(stored.flatMap(row => row.kind === "note" ? reports(row.text ?? "") : []));
      for (const line of liveReports) expect([result.wire, live].join("\n").split(line)).toHaveLength(2);
      for (const line of held) expect([followup.history, followup.prompt, followup.system].join("\n").split(line)).toHaveLength(2);
      await idle(chat);
    } finally {
      writeFileSync(join(holds, gate), "");
    }
  }, 45_000);

  it.each(["short-answer", "long-answer"] as const)("answers a blocking Codex question during a pending switch (%s)", async (chat) => {
    await send(chat, nativeQuestionRequest);
    const card = await vi.waitFor(async () => {
      const row = (await bot(chat)).messages.find((message) => message.card?.subtitle === nativeQuestion);
      expect(row?.card?.requestId).toBeDefined();
      return row!;
    }, { timeout: 20_000 });
    expect(await pick(chat, "claude")).toMatchObject({ busy: true, pendingModelSelection: { instanceId: "claude" } });
    const correction = "Actually keep the single column on phones.";
    const choice = chat === "short-answer" ? "Use two columns for the web preview."
      : `Use two columns. ${"Leave the existing spacing alone. ".repeat(6)}${correction}`;
    const response = await api<{ outcome: string }>("POST", `${path(chat)}/respond`, { requestId: card.card?.requestId, behavior: "answer", message: choice });
    expect(response).toMatchObject({ status: 200, body: { outcome: "answered" } });
    await idle(chat);
    expect(log(codexDump)).toMatchObject({ decision: { answers: { "release-layout": { answers: [choice] } } } });
    expect((await bot(chat)).messages.find((row) => row.id === card.id)?.card?.answerText).toBe(choice);
    const next = "Apply the preview layout we agreed on.";
    const result = await launch(chat, "claude", next, [nativeQuestionRequest, choice, next]);
    expect(result.tail.includes(nativeQuestion)).toBe(true);
    expect.soft(result.wire.split(choice).length).toBe(2);
    expect.soft(result.decisions).toBe(result.totalDecisions);
  }, 45_000);

  it("answers an open question card after selecting a different engine", async () => {
    const kickoff = "Start checking the release question.";
    await pick("question", "claude");
    await launch("question", "claude", kickoff, [kickoff]);
    const authorization = `Bearer ${log<ClaudeDump>(claudeDump)!.mcpConfig.mcpServers.agents.env.OMB_COMMS_TOKEN}`;
    const posted = await fetch(`${base}/api/internal/ask-user`, {
      method: "POST", headers: { authorization, "content-type": "application/json" },
      body: JSON.stringify({ fromBotId: botId("question"), fromThreadId: threadId("question"), question, choices: [answer, "Use a solid border."] }),
    });
    expect(posted.ok).toBe(true);
    const card = await vi.waitFor(async () => {
      const row = (await bot("question")).messages.find((message) => message.card?.askUser && message.card.subtitle === question);
      expect(row?.card?.answered).toBeUndefined();
      expect(row).toBeDefined();
      return row!;
    });
    await pick("question", "codex");
    const result = await launch("question", "codex", answer, [kickoff, answer], { cardId: card.id, answered: answer });
    expect(result.wire.includes(question)).toBe(true);
    expect(result.current.endsWith(answer)).toBe(true);
    expect.soft(result.wire.split(answer).length).toBe(2);
    expect((await bot("question")).messages.find((row) => row.id === card.id)?.card?.answered).toBe(answer);
  }, 45_000);

  it.each(["image", "native", "crowded"] as const)("switches after a long illustrated request (%s)", async (chat) => {
    const added: string[] = [];
    if (chat !== "image") {
      // Exercise both densities of saved values across a full round trip.
      await pick(chat, "codex");
      added.push("Begin the illustrated review.");
      const seed = await launch(chat, "codex", added[0]!, added);
      if (chat === "native") {
        expect(seed.summary).toContain("[summary trimmed to fit]");
        expect.soft(seed.wire.includes(nuance)).toBe(true);
      }
    }
    await pick(chat, "claude");
    added.push(longText);
    const result = await launch(chat, "claude", [longText, ...imageTags.slice(4, 6)].join("\n"), added);
    expect.soft(result.wire.split(longText).length).toBe(2);
    expect(result.images).toBe(2);
    expect(result.wire.includes(imageTags[2]!)).toBe(true);
    expect.soft(result.wire.includes(imageTags[0]!)).toBe(true);
    const next = "Compare both previous screenshots with these new ones before the review.";
    await pick(chat, "codex");
    const replay = await launch(chat, "codex", [next, ...imageTags.slice(6)].join("\n"), [...added, next]);
    if (chat === "native") expect(replay.injected).toBe(true);
    expect.soft(replay.wireTokens).toBeLessThan(MODEL_CONTEXT_FALLBACK * 0.75);
    expect.soft(replay.decisions).toBe(replay.totalDecisions);
    expect.soft(replay.replay.includes(longText)).toBe(true);
    expect.soft(replay.wire.includes(longEnd)).toBe(true);
    for (const tag of imageTags.slice(4, 6)) expect.soft(replay.wire.includes(tag)).toBe(true);
    for (const tag of imageTags.slice(6)) expect(replay.current.includes(tag)).toBe(true);
    expect(replay.images).toBe(0);
  }, 45_000);
});
