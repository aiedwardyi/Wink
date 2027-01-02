// Agent-to-agent comms, end to end: boots the real harness server with the
// grokAgent driver pointed at the fake ACP CLI in ask-peer mode, then has
// bot A's "agent" reach bot B through the injected agents proxy (list_bots →
// ask_bot → B runs a real depth-1 turn → reply folds back into A's answer).
// This exercises the whole chain the packaged app uses: startTurn →
// session/new mcpServers → agents-proxy → /api/internal/ask-bot →
// askBotAndWait → bus fold. The internal endpoints' auth is pinned too.
//
// The fake CLI is a shebang script — POSIX-only until resolveCliSpawn
// turned it into `node <script>` on Windows too, so the e2e half now runs
// everywhere alongside the mention-resolution units.
import type { ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";


import { mentionedBots, normalizeGroupDefaultResponder, roomResponders } from "./store.ts";
import { waitForExit } from "./testing/cleanup.ts";
import { spawnHarness as spawn, harnessFetch as fetch } from "./testing/harness-auth.ts";
import { freePort } from "./testing/ports.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_CLI = join(SERVER_DIR, "testing", "fake-acp-cli.ts");
const PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;

describe("mentionedBots", () => {
  const peers = [
    { id: "1", name: "New Bot" },
    { id: "2", name: "New Bot 2" },
    { id: "3", name: "Sam" },
    { id: "4", name: "Ghost", hidden: true },
  ];
  it("matches a tag at a word start, case-insensitively", () => {
    expect(mentionedBots("hey @sam, look", peers).map((b) => b.id)).toEqual(["3"]);
    expect(mentionedBots("@Sam first thing", peers).map((b) => b.id)).toEqual(["3"]);
  });
  it("prefers the longest name so prefixes never half-match", () => {
    expect(mentionedBots("ask @New Bot 2 about it", peers).map((b) => b.id)).toEqual(["2"]);
  });
  it("dedupes repeats and collects multiple bots", () => {
    expect(mentionedBots("@Sam and @New Bot and @Sam", peers).map((b) => b.id)).toEqual(["3", "1"]);
  });
  it("ignores emails, hidden bots, and mid-word @", () => {
    expect(mentionedBots("mail maintainer@sam.example.com please", peers)).toEqual([]);
    expect(mentionedBots("@Ghost around?", peers)).toEqual([]);
  });
  it("keeps a repeated tag on the picked one of two same-name bots", () => {
    const twins = [{ id: "first-id", name: "Mira" }, { id: "second-id", name: "Mira" }];
    expect(mentionedBots("@Mira check and @Mira report", twins, ["second-id"]).map((b) => b.id)).toEqual(["second-id"]);
    expect(mentionedBots("@Mira check and @Mira report", twins, ["first-id", "second-id"]).map((b) => b.id)).toEqual(["first-id", "second-id"]);
  });
  it("requires a word boundary at the end of the name", () => {
    expect(mentionedBots("ask @New Bottle about it", peers)).toEqual([]);
    expect(mentionedBots("@Samo is someone else", peers)).toEqual([]);
  });
});

describe("roomResponders", () => {
  const members = [
    { id: "atlas", name: "Atlas" },
    { id: "sam", name: "Sam" },
  ];

  it("routes an unmentioned message to the configured lead", () => {
    expect(roomResponders("hello there", members, { kind: "member", botId: "atlas" })).toEqual([members[0]]);
  });

  it("lets explicit mentions override the configured lead", () => {
    expect(roomResponders("@Sam take this", members, { kind: "member", botId: "atlas" })).toEqual([members[1]]);
  });

  it("supports everyone and mentions-only room policies", () => {
    expect(roomResponders("hello", members, { kind: "everyone" })).toEqual(members);
    expect(roomResponders("hello", members, { kind: "mentions" })).toEqual([]);
    expect(roomResponders("@everyone hello", members, { kind: "mentions" })).toEqual(members);
  });

  it("keeps bot-to-bot channels on their last-speaker routing", () => {
    expect(normalizeGroupDefaultResponder({ kind: "everyone" }, members.map((member) => member.id), true)).toEqual({
      kind: "mentions",
    });
  });
});

describe("comms e2e (fake ACP fleet)", () => {
  let child: ChildProcess;
  let home: string;
  let stderr = "";

  const api = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers: body ? { "content-type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json() };
  };

  beforeAll(async () => {
    chmodSync(FAKE_CLI, 0o755);
    home = createFixtureHome("omb-comms-test-");
    mkdirSync(join(home, ".grok"), { recursive: true });
    writeFileSync(join(home, ".grok", "auth.json"), JSON.stringify({ account: { key: "test-key" } }));
    mkdirSync(join(home, ".orbit"), { recursive: true });
    writeFileSync(
      join(home, ".orbit", "config.json"),
      JSON.stringify({
        instances: {
          // the ask-peer fleet: both bots run "ask-peer" so A can ask B
          // synchronously (existing ask_bot e2e + the approval-gate e2e,
          // which uses the same sync path under a human card).
          grok: {
            driver: "grokAgent",
            environment: { FAKE_ACP_MODE: "ask-peer" },
            config: { cli: FAKE_CLI, fullAuto: true },
          },
          roomHappy: {
            driver: "grokAgent",
            environment: { FAKE_ACP_MODE: "happy" },
            config: { cli: FAKE_CLI, fullAuto: true },
          },
          // a peer that stops on a permission card, so the asking bot's own
          // 1:1 can be checked while the ask is blocked on a human
          helperPermission: {
            driver: "grokAgent",
            environment: { FAKE_ACP_MODE: "permission" },
            config: { cli: FAKE_CLI, fullAuto: false },
          },
          // two sequential cards in ONE peer turn — the asking conversation
          // only needs telling once that the peer is blocked on a human
          helperPermissionTwice: {
            driver: "grokAgent",
            environment: { FAKE_ACP_MODE: "permission-twice" },
            config: { cli: FAKE_CLI, fullAuto: false },
          },
          // create_channel e2e: one bot opens a shared room with a peer
          channelCreator: {
            driver: "grokAgent",
            environment: { FAKE_ACP_MODE: "channel-peer" },
            config: { cli: FAKE_CLI, fullAuto: true },
          },
          askerDelegate: {
            driver: "grokAgent",
            environment: { FAKE_ACP_MODE: "delegate-peer" },
            config: { cli: FAKE_CLI, fullAuto: true },
          },
          // echoes the WHOLE prompt (system + turn text) back as its reply,
          // so a test can read the system prompt a Chief's turn was actually
          // built with instead of asserting on index.ts source text
          chiefEcho: {
            driver: "grokAgent",
            environment: { FAKE_ACP_MODE: "echo-gated" },
            config: { cli: FAKE_CLI, fullAuto: true },
          },
          chiefCreator: {
            driver: "grokAgent",
            environment: { FAKE_ACP_MODE: "create-peer" },
            config: { cli: FAKE_CLI, fullAuto: true },
          },
          // a peer whose agent crashes at initialize — the delegated turn
          // ends with ok=false, so the channel must show a failed terminal
          // chip, not silence.
          helperCrash: {
            driver: "grokAgent",
            environment: { FAKE_ACP_MODE: "exit-early" },
            config: { cli: FAKE_CLI, fullAuto: true },
          },
          // a successful peer turn that deliberately emits no assistant
          // text: the channel records it as no reply.
          helperEmpty: {
            driver: "grokAgent",
            environment: { FAKE_ACP_MODE: "empty-reply" },
            config: { cli: FAKE_CLI, fullAuto: true },
          },
          // a turn that remains busy until provider reload disposes it.
          helperHang: {
            driver: "grokAgent",
            environment: { FAKE_ACP_MODE: "hang" },
            config: { cli: FAKE_CLI, fullAuto: true },
          },
        },
      }),
    );

    const env: NodeJS.ProcessEnv = {
      HOME: home,
      USERPROFILE: home,
      OMB_PORT: String(PORT),
    };
    if (process.env.PATH) env.PATH = process.env.PATH;
    // Without SystemRoot, winsock fails to initialize in the child.
    if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
    child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
      cwd: join(SERVER_DIR, ".."),
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    child.stderr!.on("data", (c) => (stderr += c));

    const deadline = Date.now() + 20_000;
    for (;;) {
      try {
        const res = await fetch(`${BASE}/api/health`);
        if (res.ok) break;
      } catch {
        /* not up yet */
      }
      if (Date.now() > deadline) throw new Error(`server never came up. stderr:\n${stderr}`);
      if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode}. stderr:\n${stderr}`);
      await new Promise((r) => setTimeout(r, 150));
    }
  }, 30_000);

  afterAll(async () => {
    await waitForExit(child, { signal: "SIGTERM" });
    removeTestData(home);
  });

  it("seals the internal comms endpoints behind the boot token", async () => {
    const agents = await api("GET", "/api/internal/agents?self=x");
    expect(agents.status).toBe(401);
    const ask = await api("POST", "/api/internal/ask-bot", { toBotId: "x", message: "hi" });
    expect(ask.status).toBe(401);
  });

  it(
    "carries a question from bot A through the agents proxy to bot B and back",
    async () => {
      // deterministic roster: add only Asker + Helper
      const selection = { instanceId: "grok", model: "fake-model" };
      const helper = (await api("POST", "/api/bots")).body.bot;
      await api("PATCH", `/api/bots/${helper.id}`, { name: "Helper", modelSelection: selection });
      const asker = (await api("POST", "/api/bots")).body.bot;
      await api("PATCH", `/api/bots/${asker.id}`, { name: "Asker", modelSelection: selection });

      const send = await api("POST", `/api/bots/${asker.id}/messages`, { text: "hey @Helper ping" });
      expect(send.status).toBe(202);

      // wait for A's turn to settle with the peer's reply folded in
      const deadline = Date.now() + 25_000;
      let askerBot: any;
      for (;;) {
        askerBot = (await api("GET", "/api/bots")).body.bots.find((b: any) => b.id === asker.id);
        const settled = askerBot.messages.some(
          (m: any) => m.kind === "text" && m.role === "bot" && m.text?.includes("peer says:"),
        );
        if (settled && !askerBot.busy) break;
        if (Date.now() > deadline) {
          throw new Error(
            `A never got the peer reply. messages: ${JSON.stringify(askerBot.messages.slice(-6))}\nstderr: ${stderr.slice(-2000)}`,
          );
        }
        await new Promise((r) => setTimeout(r, 250));
      }

      // A's answer contains B's actual reply, via the proxy's wrapper
      const reply = askerBot.messages.findLast((m: any) => m.kind === "text" && m.role === "bot");
      expect(reply.text).toContain("Helper replied:");
      expect(reply.text).toContain("hello from fake acp"); // B's happy-path turn text

      // visibility: A's thread shows the reply under a clickable chip
      // that links to the auto-created bot⇄bot channel
      const note = askerBot.messages.find((m: any) => m.kind === "activity" && m.tool?.name === "Reply from @Helper");
      expect(note).toBeTruthy();
      expect(note.text).toContain("hello from fake acp");
      expect(reply.text).toContain("The user sees this reply in the chat");
      expect(note.comm?.groupId).toBeTruthy();
      expect(note.comm?.withName).toBe("Helper");

      // the exchange is mirrored into that channel, attributed to each bot
      const state = (await api("GET", "/api/bots")).body;
      const channel = state.groups.find((g: any) => g.id === note.comm.groupId);
      expect(channel?.dm).toBe(true);
      expect(channel.memberIds).toContain(asker.id);
      expect(channel.memberIds).toContain(helper.id);
      expect(channel.messages.some((m: any) => m.from?.botId === asker.id)).toBe(true);
      expect(channel.messages.some((m: any) => m.from?.botId === helper.id && m.text?.includes("hello from fake acp"))).toBe(true);

      // B's thread received the attributed message and ran a real turn,
      // plus a receive-side chip pointing at the same channel
      const helperBot = state.bots.find((b: any) => b.id === helper.id);
      const inbound = helperBot.messages.find((m: any) => m.role === "user" && m.kind === "text");
      expect(inbound.text).not.toContain("[Message from ");
      expect(inbound.text).toBe("ping from fake");
      // the record itself has to say who wrote it: a text prefix is not
      // attribution, and without `from` this reads as the user's own line
      expect(inbound.from?.botId).toBe(asker.id);
      expect(inbound.comm?.groupId).toBe(note.comm.groupId);
      // and a peer's opening line must not name the user's private task
      expect(helperBot.tasks.some((t: any) => t.title.includes("Message from"))).toBe(false);
      const rnote = helperBot.messages.find((m: any) => m.kind === "activity" && m.tool?.name === "Message from @Asker");
      expect(rnote?.comm?.groupId).toBe(note.comm.groupId);
      expect(helperBot.busy).toBeFalsy();
    },
    40_000,
  );

  it(
    "lets a section Chief create an operator with its settings and delegate work to it",
    async () => {
      const chief = (await api("POST", "/api/bots")).body.bot;
      await api("PATCH", `/api/bots/${chief.id}`, {
        name: "Atlas",
        section: "Launch",
        chiefOfStaff: true,
        modelSelection: { instanceId: "chiefCreator", model: "fake-model" },
      });

      const send = await api("POST", `/api/bots/${chief.id}/messages`, {
        text: "Create the specialist team and start the design review.",
      });
      expect(send.status).toBe(202);

      const deadline = Date.now() + 30_000;
      let operator: any;
      for (;;) {
        const state = (await api("GET", "/api/bots")).body;
        operator = state.bots.find((bot: any) => bot.name === "Pixel" && bot.section === "Launch");
        const replied = operator?.messages.some(
          (message: any) => message.role === "bot" && message.text?.includes("hello from fake acp"),
        );
        if (operator && replied && !operator.busy) break;
        if (Date.now() > deadline) {
          throw new Error(`Chief never created and delegated to Pixel. stderr: ${stderr.slice(-2000)}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 250));
      }

      expect(operator).toMatchObject({
        title: "Product designer",
        description: "Design and review the user experience.",
        section: "Launch",
        composio: true,
        autoApprove: true,
        approvePeerComms: false,
        modelSelection: { instanceId: "chiefCreator", model: "fake-model" },
      });
      expect(operator.chiefOfStaff).toBeFalsy();
      expect(operator.messages.some((message: any) => message.text?.includes("Review the new onboarding flow."))).toBe(true);
    },
    45_000,
  );

  // The 1:1 Chief's coordination framing is gated on the user's own @tag.
  // Read it off a real turn: the Chief runs on an engine that echoes the
  // prompt it was given, so this asserts the built system prompt, not source.
  it(
    "gives a 1:1 Chief the fan-out framing only on a turn the user tagged",
    async () => {
      const mate = (await api("POST", "/api/bots")).body.bot;
      await api("PATCH", `/api/bots/${mate.id}`, {
        name: "Quill",
        section: "TagScope",
        modelSelection: { instanceId: "grok", model: "fake-model" },
      });
      const chief = (await api("POST", "/api/bots")).body.bot;
      await api("PATCH", `/api/bots/${chief.id}`, {
        name: "Atlas",
        section: "TagScope",
        chiefOfStaff: true,
        modelSelection: { instanceId: "chiefEcho", model: "fake-model" },
      });

      const echoes = async (): Promise<string[]> => {
        const state = (await api("GET", "/api/bots")).body;
        const bot = state.bots.find((b: any) => b.id === chief.id);
        return bot.messages
          .filter((m: any) => m.role === "bot" && m.kind === "text" && m.text?.startsWith("echo: "))
          .map((m: any) => m.text as string);
      };
      const settled = async (count: number, what: string) => {
        const deadline = Date.now() + 30_000;
        for (;;) {
          const seen = await echoes();
          const state = (await api("GET", "/api/bots")).body;
          const bot = state.bots.find((b: any) => b.id === chief.id);
          if (seen.length >= count && !bot.busy) return seen;
          if (Date.now() > deadline) throw new Error(`${what} never landed. stderr: ${stderr.slice(-2000)}`);
          await new Promise((r) => setTimeout(r, 200));
        }
      };

      expect((await api("POST", `/api/bots/${chief.id}/messages`, { text: "what is the plan" })).status).toBe(202);
      const untagged = (await settled(1, "the untagged turn"))[0];
      // a teammate exists, but the user did not ask for one
      expect(untagged).toContain("Current TagScope section team:");
      expect(untagged).toContain("Answer the user directly");
      expect(untagged).not.toContain("You may consult more than one teammate");
      expect(untagged).not.toContain("Call the agents tools.");

      expect((await api("POST", `/api/bots/${chief.id}/messages`, { text: "hey @Quill take a look" })).status).toBe(202);
      const tagged = (await settled(2, "the tagged turn"))[1];
      expect(tagged).toContain("You may consult more than one teammate");
      expect(tagged).toContain("Call the agents tools.");
      expect(tagged).not.toContain("Answer the user directly");
    },
    60_000,
  );

  it(
    "files a bot-created channel in the bot's own section and leaves setup to the user",
    async () => {
      const helper = (await api("POST", "/api/bots")).body.bot;
      await api("PATCH", `/api/bots/${helper.id}`, {
        name: "Roomie",
        section: "RoomScope",
        modelSelection: { instanceId: "grok", model: "fake-model" },
      });
      const author = (await api("POST", "/api/bots")).body.bot;
      await api("PATCH", `/api/bots/${author.id}`, {
        name: "Opener",
        section: "RoomScope",
        modelSelection: { instanceId: "channelCreator", model: "fake-model" },
      });

      const send = await api("POST", `/api/bots/${author.id}/messages`, { text: "open a room with @Roomie" });
      expect(send.status).toBe(202);

      const deadline = Date.now() + 30_000;
      let room: any;
      for (;;) {
        const state = (await api("GET", "/api/bots")).body;
        room = state.groups.find((g: any) => g.name === "Launch room");
        if (room) break;
        if (Date.now() > deadline) {
          throw new Error(`create_channel never landed. stderr: ${stderr.slice(-2000)}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 250));
      }

      expect(room.memberIds).toContain(author.id);
      expect(room.memberIds).toContain(helper.id);
      // a bot may not file a room outside its own section
      expect(room.section).toBe("RoomScope");
      expect(room.setupCompletedAt).toBeTruthy();
      expect(room.defaultResponder).toEqual({ kind: "everyone" });
    },
    45_000,
  );

  // ── async peer handoff (delegate_bot) ───────────────────────────────
  // A's fake CLI uses FAKE_ACP_MODE=delegate-peer, which calls delegate_bot
  // (returns immediately with "Delegation queued"). After A's turn
  // settles, the harness fires B's depth-1 turn, which runs plain happy text.
  // The exchange mirrors into a bot⇄bot channel
  // and shows up as chips on both 1:1 threads, just like ask_bot.
  it(
    "hands the task off async via delegate_bot and lets B run after A's turn settles",
    async () => {
      const seeded = (await api("GET", "/api/bots")).body.bots[0];
      await api("PATCH", `/api/bots/${seeded.id}`, { hidden: true });
      const helperSelection = { instanceId: "grok", model: "fake-model" };
      const askerSelection = { instanceId: "askerDelegate", model: "fake-model" };
      const helper = (await api("POST", "/api/bots")).body.bot;
      await api("PATCH", `/api/bots/${helper.id}`, { name: "Helper", modelSelection: helperSelection });
      const asker = (await api("POST", "/api/bots")).body.bot;
      await api("PATCH", `/api/bots/${asker.id}`, { name: "Asker", modelSelection: askerSelection });

      const send = await api("POST", `/api/bots/${asker.id}/messages`, { text: "hey @Helper please pick this up" });
      expect(send.status).toBe(202);

      // wait for A's turn to settle: it should NOT have a "peer says:" line
      // (delegate_bot doesn't return the peer's reply to A) and the channel
      // chip should be the "Messaged @Helper" kind, not the ask_bot one.
      const deadline = Date.now() + 30_000;
      let askerBot: any;
      let helperBot: any;
      let note: any;
      for (;;) {
        const state = (await api("GET", "/api/bots")).body;
        askerBot = state.bots.find((b: any) => b.id === asker.id);
        helperBot = state.bots.find((b: any) => b.id === helper.id);
        // A's "Delegated to @Helper: followup" chip proves the queue ran.
        // We also want B to have actually run (its busy flag is false and
        // it has a bot text reply).
        const askerDelegated = askerBot.messages.some(
          (m: any) => m.kind === "activity" && m.comm && m.tool?.name?.includes("@Helper"),
        );
        note = askerBot.messages.find(
          (m: any) => m.kind === "activity" && m.comm?.withName === "Helper",
        );
        const helperReplied = helperBot.messages.some(
          (m: any) => m.role === "bot" && m.kind === "text" && m.text?.includes("hello from fake acp"),
        );
        if (askerDelegated && note && helperReplied && !helperBot.busy) break;
        if (Date.now() > deadline) {
          throw new Error(
            `delegate handoff never settled. asker busy=${askerBot.busy} helper busy=${helperBot.busy}\n` +
              `asker tail: ${JSON.stringify(askerBot.messages.slice(-8))}\n` +
              `helper tail: ${JSON.stringify(helperBot.messages.slice(-6))}\n` +
              `stderr: ${stderr.slice(-2000)}`,
          );
        }
        await new Promise((r) => setTimeout(r, 250));
      }

      // A's reply is the queue-ack text the proxy returns, NOT a peer reply
      const askerFinal = askerBot.messages.findLast((m: any) => m.kind === "text" && m.role === "bot");
      expect(askerFinal.text).toContain("delegated:");
      expect(askerFinal.text).not.toContain("hello from fake acp");

      // A's comm chip links to the channel, attributed to @Helper
      expect(note).toBeTruthy();
      expect(note.comm?.groupId).toBeTruthy();
      expect(note.comm?.withName).toBe("Helper");

      // B ran a depth-1 turn: the inbound user text carries the delegation
      // prefix, B's reply is the happy-mode line (no agents integration).
      const helperInbound = helperBot.messages.find(
        (m: any) => m.role === "user" && m.kind === "text",
      );
      expect(helperInbound.text).not.toContain("[Delegated by ");
      expect(helperInbound.text).toContain("delegated task");
      expect(helperInbound.text).toContain("[Reason: followup]");
      const helperReply = helperBot.messages.findLast(
        (m: any) => m.kind === "text" && m.role === "bot",
      );
      expect(helperReply.text).toContain("hello from fake acp");

      // channel mirrors both sides, attributed by bot
      const state = (await api("GET", "/api/bots")).body;
      const channel = state.groups.find((g: any) => g.id === note.comm.groupId);
      expect(channel?.dm).toBe(true);
      expect(channel.memberIds).toContain(asker.id);
      expect(channel.memberIds).toContain(helper.id);
      // A's outgoing task is mirrored into the channel attributed to A.
      expect(
        channel.messages.some((m: any) => m.from?.botId === asker.id && m.text?.includes("delegated task")),
      ).toBe(true);
      // B's reply IS mirrored too: the channel is the full record of the
      // handoff — every terminal state of an async delegation is visible
      // where the human is looking, not just the request.
      expect(
        channel.messages.some((m: any) => m.from?.botId === helper.id && m.text?.includes("hello from fake acp")),
      ).toBe(true);

      // B's receive-side chip points at the same channel
      const helperNote = helperBot.messages.find(
        (m: any) => m.kind === "activity" && m.tool?.name === "Message from @Asker",
      );
      expect(helperNote?.comm?.groupId).toBe(note.comm.groupId);
      expect(helperBot.busy).toBeFalsy();
      expect(askerBot.busy).toBeFalsy();
    },
    45_000,
  );

  // A delegated turn dispatching on B is not B's owner reading anything -
  // the old code cleared unread at the start of every turn regardless of
  // who started it, so a delegation would silently wipe a badge nobody saw.
  it(
    "leaves B's unread flag alone when a delegated turn dispatches on it",
    async () => {
      const seeded = (await api("GET", "/api/bots")).body.bots[0];
      await api("PATCH", `/api/bots/${seeded.id}`, { hidden: true });
      const helperSelection = { instanceId: "grok", model: "fake-model" };
      const askerSelection = { instanceId: "askerDelegate", model: "fake-model" };
      const helper = (await api("POST", "/api/bots")).body.bot;
      await api("PATCH", `/api/bots/${helper.id}`, { name: "Helper", modelSelection: helperSelection });
      const asker = (await api("POST", "/api/bots")).body.bot;
      await api("PATCH", `/api/bots/${asker.id}`, { name: "Asker", modelSelection: askerSelection });

      await api("PATCH", `/api/bots/${helper.id}`, { unread: true });

      const send = await api("POST", `/api/bots/${asker.id}/messages`, { text: "hey @Helper please pick this up" });
      expect(send.status).toBe(202);

      const deadline = Date.now() + 30_000;
      let helperBot: any;
      for (;;) {
        const state = (await api("GET", "/api/bots")).body;
        helperBot = state.bots.find((b: any) => b.id === helper.id);
        const helperReplied = helperBot.messages.some(
          (m: any) => m.role === "bot" && m.kind === "text" && m.text?.includes("hello from fake acp"),
        );
        if (helperReplied && !helperBot.busy) break;
        if (Date.now() > deadline) {
          throw new Error(
            `delegated turn on B never settled. helper busy=${helperBot.busy}\n` +
              `helper tail: ${JSON.stringify(helperBot.messages.slice(-6))}\nstderr: ${stderr.slice(-2000)}`,
          );
        }
        await new Promise((r) => setTimeout(r, 250));
      }

      expect(helperBot.unread).toBe(true);
    },
    45_000,
  );

  // ── delegation terminal-state mirroring ─────────────────────────────
  // A delegated turn is fire-and-forget: nobody waits for B, so the ONLY
  // place a human would ever see how it ended is the A⇄B channel. These
  // tests pin an ok turn with no reply plus both other non-happy terminal states:
  // the delegated turn crashed, and the delegated turn never started.
  it(
    "mirrors an ok delegated turn with no reply as a failed terminal chip",
    async () => {
      const seeded = (await api("GET", "/api/bots")).body.bots[0];
      await api("PATCH", `/api/bots/${seeded.id}`, { hidden: true });
      const helper = (await api("POST", "/api/bots")).body.bot;
      await api("PATCH", `/api/bots/${helper.id}`, {
        name: "Helper",
        modelSelection: { instanceId: "helperEmpty", model: "fake-model" },
      });
      const asker = (await api("POST", "/api/bots")).body.bot;
      await api("PATCH", `/api/bots/${asker.id}`, {
        name: "Asker",
        modelSelection: { instanceId: "askerDelegate", model: "fake-model" },
      });

      const send = await api("POST", `/api/bots/${asker.id}/messages`, { text: "hey @Helper please pick this up" });
      expect(send.status).toBe(202);

      const deadline = Date.now() + 30_000;
      let channel: any;
      for (;;) {
        const state = (await api("GET", "/api/bots")).body;
        const askerBot = state.bots.find((b: any) => b.id === asker.id);
        const note = askerBot.messages.find(
          (m: any) => m.kind === "activity" && m.comm?.withName === "Helper",
        );
        channel = note?.comm?.groupId
          ? state.groups.find((g: any) => g.id === note.comm.groupId)
          : undefined;
        const terminal = channel?.messages.some(
          (m: any) =>
            m.from?.botId === helper.id
            && m.kind === "activity"
            && m.tool?.ok === false
            && m.tool?.name === "No reply from @Helper",
        );
        if (terminal) break;
        if (Date.now() > deadline) {
          throw new Error(
            `no failed terminal chip in channel. channel tail: ${JSON.stringify(channel?.messages?.slice(-6))}\n` +
              `stderr: ${stderr.slice(-2000)}`,
          );
        }
        await new Promise((r) => setTimeout(r, 250));
      }
    },
    45_000,
  );

  it(
    "keeps a delegated turn running through an unrelated provider save",
    async () => {
      const seeded = (await api("GET", "/api/bots")).body.bots[0];
      await api("PATCH", `/api/bots/${seeded.id}`, { hidden: true });
      const helper = (await api("POST", "/api/bots")).body.bot;
      await api("PATCH", `/api/bots/${helper.id}`, {
        name: "Helper",
        modelSelection: { instanceId: "helperHang", model: "fake-model" },
      });
      const asker = (await api("POST", "/api/bots")).body.bot;
      await api("PATCH", `/api/bots/${asker.id}`, {
        name: "Asker",
        modelSelection: { instanceId: "askerDelegate", model: "fake-model" },
      });

      const send = await api("POST", `/api/bots/${asker.id}/messages`, { text: "hey @Helper please pick this up" });
      expect(send.status).toBe(202);

      let channelId: string | undefined;
      const busyDeadline = Date.now() + 30_000;
      for (;;) {
        const state = (await api("GET", "/api/bots")).body;
        const askerBot = state.bots.find((b: any) => b.id === asker.id);
        const helperBot = state.bots.find((b: any) => b.id === helper.id);
        channelId = askerBot.messages.find(
          (m: any) => m.kind === "activity" && m.comm?.withName === "Helper",
        )?.comm?.groupId;
        if (channelId && helperBot.busy) break;
        if (Date.now() > busyDeadline) {
          throw new Error(`delegated hanging turn never started. stderr: ${stderr.slice(-2000)}`);
        }
        await new Promise((r) => setTimeout(r, 250));
      }

      const reload = await api("PUT", "/api/config", { xai: { key: "xai_reload_test" } });
      expect(reload.status).toBe(200);
      await new Promise((r) => setTimeout(r, 1_500));

      const state = (await api("GET", "/api/bots")).body;
      const channel = state.groups.find((g: any) => g.id === channelId);
      expect(state.bots.find((b: any) => b.id === helper.id).busy).toBe(true);
      expect(channel?.messages.some((m: any) => m.from?.botId === helper.id && m.tool?.ok === false)).toBe(false);
    },
    60_000,
  );

  it(
    "mirrors a crashed delegated turn into the channel as a failed terminal chip",
    async () => {
      const seeded = (await api("GET", "/api/bots")).body.bots[0];
      await api("PATCH", `/api/bots/${seeded.id}`, { hidden: true });
      const helper = (await api("POST", "/api/bots")).body.bot;
      await api("PATCH", `/api/bots/${helper.id}`, {
        name: "Helper",
        modelSelection: { instanceId: "helperCrash", model: "fake-model" },
      });
      const asker = (await api("POST", "/api/bots")).body.bot;
      await api("PATCH", `/api/bots/${asker.id}`, {
        name: "Asker",
        modelSelection: { instanceId: "askerDelegate", model: "fake-model" },
      });

      const send = await api("POST", `/api/bots/${asker.id}/messages`, { text: "hey @Helper please pick this up" });
      expect(send.status).toBe(202);

      // settle = the channel exists (request mirrored) and carries the
      // failed terminal chip (B's turn started and crashed at initialize)
      const deadline = Date.now() + 30_000;
      let channel: any;
      for (;;) {
        const state = (await api("GET", "/api/bots")).body;
        const askerBot = state.bots.find((b: any) => b.id === asker.id);
        const note = askerBot.messages.find(
          (m: any) => m.kind === "activity" && m.comm?.withName === "Helper",
        );
        channel = note?.comm?.groupId
          ? state.groups.find((g: any) => g.id === note.comm.groupId)
          : undefined;
        const terminal = channel?.messages.some(
          (m: any) => m.kind === "activity" && m.tool?.ok === false && m.tool?.name?.includes("did not finish"),
        );
        if (terminal) break;
        if (Date.now() > deadline) {
          throw new Error(
            `no failed terminal chip in channel. channel tail: ${JSON.stringify(channel?.messages?.slice(-6))}\n` +
              `stderr: ${stderr.slice(-2000)}`,
          );
        }
        await new Promise((r) => setTimeout(r, 250));
      }

      // the request side of the exchange is still there, attributed to A —
      // the channel reads as a complete (if unsuccessful) handoff
      expect(
        channel.messages.some((m: any) => m.from?.botId === asker.id && m.text?.includes("delegated task")),
      ).toBe(true);
    },
    45_000,
  );

  it(
    "mirrors a delegation that could not start into the channel",
    async () => {
      const seeded = (await api("GET", "/api/bots")).body.bots[0];
      await api("PATCH", `/api/bots/${seeded.id}`, { hidden: true });
      const helper = (await api("POST", "/api/bots")).body.bot;
      // no such instance — startTurn rejects, so B's turn never starts
      await api("PATCH", `/api/bots/${helper.id}`, {
        name: "Helper",
        modelSelection: { instanceId: "missing-instance", model: "fake-model" },
      });
      const asker = (await api("POST", "/api/bots")).body.bot;
      await api("PATCH", `/api/bots/${asker.id}`, {
        name: "Asker",
        modelSelection: { instanceId: "askerDelegate", model: "fake-model" },
      });

      const send = await api("POST", `/api/bots/${asker.id}/messages`, { text: "hey @Helper please pick this up" });
      expect(send.status).toBe(202);

      const deadline = Date.now() + 30_000;
      let channel: any;
      let sourceChip: any;
      for (;;) {
        const state = (await api("GET", "/api/bots")).body;
        const askerBot = state.bots.find((b: any) => b.id === asker.id);
        const note = askerBot.messages.find(
          (m: any) => m.kind === "activity" && m.comm?.withName === "Helper",
        );
        sourceChip = askerBot.messages.find(
          (m: any) => m.kind === "activity" && m.tool?.ok === false && m.tool?.name?.includes("could not start"),
        );
        channel = note?.comm?.groupId
          ? state.groups.find((g: any) => g.id === note.comm.groupId)
          : undefined;
        const terminal = channel?.messages.some(
          (m: any) => m.kind === "activity" && m.tool?.ok === false && m.tool?.name?.includes("could not start"),
        );
        if (sourceChip && terminal) break;
        if (Date.now() > deadline) {
          throw new Error(
            `could-not-start not mirrored. sourceChip=${JSON.stringify(sourceChip)}\n` +
              `channel tail: ${JSON.stringify(channel?.messages?.slice(-6))}\nstderr: ${stderr.slice(-2000)}`,
          );
        }
        await new Promise((r) => setTimeout(r, 250));
      }
    },
    45_000,
  );

  // A delegation that never starts emits no turn.completed, so the note of
  // where it was asked from has to be cleared by the failure path itself.
  // Left behind, the next unrelated card on that bot's thread is reported
  // back to a conversation that has nothing to do with it.
  it(
    "does not blame an unrelated card on a delegation that never started",
    async () => {
      const ghost = (await api("POST", "/api/bots")).body.bot;
      await api("PATCH", `/api/bots/${ghost.id}`, {
        name: "Ghost",
        section: "StaleScope",
        // new bots default to Auto; this peer needs Ask mode so its later
        // permission request raises a card instead of auto-approving
        autoApprove: false,
        // no such instance — startTurn rejects, so the delegated turn never starts
        modelSelection: { instanceId: "missing-instance", model: "fake-model" },
      });
      const handoff = (await api("POST", "/api/bots")).body.bot;
      await api("PATCH", `/api/bots/${handoff.id}`, {
        name: "Handoff",
        section: "StaleScope",
        modelSelection: { instanceId: "askerDelegate", model: "fake-model" },
      });

      expect((await api("POST", `/api/bots/${handoff.id}/messages`, { text: "hey @Ghost take this" })).status).toBe(202);

      const failed = Date.now() + 30_000;
      for (;;) {
        const state = (await api("GET", "/api/bots")).body;
        const handoffBot = state.bots.find((b: any) => b.id === handoff.id);
        const chip = handoffBot.messages.find(
          (m: any) => m.kind === "activity" && m.tool?.ok === false && m.tool?.name?.includes("could not start"),
        );
        if (chip && !handoffBot.busy) break;
        if (Date.now() > failed) throw new Error(`delegation never failed to start. stderr: ${stderr.slice(-2000)}`);
        await new Promise((r) => setTimeout(r, 250));
      }

      // give the peer a working engine that stops on a card, then talk to it
      // DIRECTLY — the failed handoff is long over and has no part in this
      await api("PATCH", `/api/bots/${ghost.id}`, {
        modelSelection: { instanceId: "helperPermission", model: "fake-model" },
      });
      expect((await api("POST", `/api/bots/${ghost.id}/messages`, { text: "run something" })).status).toBe(202);

      let card: any;
      const carded = Date.now() + 25_000;
      for (;;) {
        const state = (await api("GET", "/api/bots")).body;
        const ghostBot = state.bots.find((b: any) => b.id === ghost.id);
        card = ghostBot.messages.find((m: any) => m.kind === "options" && m.card?.requestId && !m.card?.answered);
        if (card) break;
        if (Date.now() > carded) throw new Error(`peer never raised a card. stderr: ${stderr.slice(-2000)}`);
        await new Promise((r) => setTimeout(r, 200));
      }

      const state = (await api("GET", "/api/bots")).body;
      const handoffBot = state.bots.find((b: any) => b.id === handoff.id);
      expect(
        handoffBot.messages.some((m: any) => /waiting on your approval/i.test(m.tool?.name ?? "")),
      ).toBe(false);

      // answer it so nothing is left hanging behind us
      expect((await api("POST", `/api/bots/${ghost.id}/respond`, {
        requestId: card.card.requestId,
        behavior: "allow",
      })).status).toBe(200);
      const settle = Date.now() + 25_000;
      for (;;) {
        const fresh = (await api("GET", "/api/bots")).body.bots.find((b: any) => b.id === ghost.id);
        if (!fresh.busy) break;
        if (Date.now() > settle) throw new Error(`peer never settled. stderr: ${stderr.slice(-2000)}`);
        await new Promise((r) => setTimeout(r, 250));
      }
    },
    60_000,
  );

  // A handoff queued from a room is reported back into that room by
  // finalizeDelegationWatch. The start-failure path used to append its own
  // chip on top, so one dead delegation read as two failures in one thread.
  it(
    "reports a delegation that never started to its room exactly once",
    async () => {
      const ghost = (await api("POST", "/api/bots")).body.bot;
      await api("PATCH", `/api/bots/${ghost.id}`, {
        name: "RoomGhost",
        section: "RoomFailScope",
        // no such instance — startTurn rejects, so the delegated turn never starts
        modelSelection: { instanceId: "missing-instance", model: "fake-model" },
      });
      const handoff = (await api("POST", "/api/bots")).body.bot;
      await api("PATCH", `/api/bots/${handoff.id}`, {
        name: "RoomHandoff",
        section: "RoomFailScope",
        modelSelection: { instanceId: "askerDelegate", model: "fake-model" },
      });
      const room = (await api("POST", "/api/groups", {
        name: "Handoff room",
        memberIds: [handoff.id, ghost.id],
        section: "RoomFailScope",
        setup: { bulletin: "", defaultResponder: { kind: "member", botId: handoff.id } },
      })).body.group;

      expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "hand this to the peer" })).status).toBe(202);

      // both writes land in the same tick, so the first chip seen is the
      // whole report — counting it is the assertion, not that one exists
      const deadline = Date.now() + 30_000;
      let chips: any[] = [];
      for (;;) {
        const live = (await api("GET", "/api/bots")).body.groups.find((g: any) => g.id === room.id);
        chips = live.messages.filter(
          (m: any) => m.kind === "activity" && m.tool?.ok === false && m.tool?.name?.includes("could not start"),
        );
        if (chips.length) break;
        if (Date.now() > deadline) {
          throw new Error(
            `room never heard the delegation failed
` +
              `room tail: ${JSON.stringify(live?.messages?.slice(-8))}
stderr: ${stderr.slice(-2000)}`,
          );
        }
        await new Promise((r) => setTimeout(r, 250));
      }
      expect(chips).toHaveLength(1);
    },
    45_000,
  );

  // ── approval gate (approvePeerComms) ─────────────────────────────────
  // When the SOURCE bot has approvePeerComms = true, an ask_bot call must
  // not run the peer turn until the user clicks Allow on a card pushed to
  // the source's thread. The card carries a requestId that
  // /api/bots/:id/respond resolves BEFORE forwarding to the provider
  // adapter, so the provider never sees the request.
  it(
    "blocks ask_bot behind a card and only runs B after the user allows",
    async () => {
      const seeded = (await api("GET", "/api/bots")).body.bots[0];
      await api("PATCH", `/api/bots/${seeded.id}`, { hidden: true });
      const selection = { instanceId: "grok", model: "fake-model" };
      const helper = (await api("POST", "/api/bots")).body.bot;
      await api("PATCH", `/api/bots/${helper.id}`, { name: "Helper", modelSelection: selection });
      const asker = (await api("POST", "/api/bots")).body.bot;
      // approvePeerComms on the SOURCE bot — the test's whole point
      const approval = await api("PATCH", `/api/bots/${asker.id}`, {
        name: "Asker",
        modelSelection: selection,
        approvePeerComms: true,
      });
      expect(approval.status).toBe(200);
      expect(approval.body.bot.approvePeerComms).toBe(true);

      const send = await api("POST", `/api/bots/${asker.id}/messages`, { text: "hey @Helper needs approval" });
      expect(send.status).toBe(202);

      // Wait for the options card to appear on A's thread. While the card
      // is open, B MUST NOT have started: no inbound user message, not busy,
      // no reply text.
      let askerBot: any;
      let helperBot: any;
      let card: any;
      const cardDeadline = Date.now() + 20_000;
      for (;;) {
        const state = (await api("GET", "/api/bots")).body;
        askerBot = state.bots.find((b: any) => b.id === asker.id);
        helperBot = state.bots.find((b: any) => b.id === helper.id);
        card = askerBot.messages.find(
          (m: any) => m.kind === "options" && m.card?.requestId && m.card?.tool === "ask_bot",
        );
        const helperStarted =
          helperBot.messages.some((m: any) => m.role === "user" && m.kind === "text") ||
          helperBot.busy;
        if (card && !helperStarted) break;
        if (Date.now() > cardDeadline) {
          throw new Error(
            `approval card never appeared or B started anyway\n` +
              `asker tail: ${JSON.stringify(askerBot.messages.slice(-8))}\n` +
              `helper tail: ${JSON.stringify(helperBot.messages.slice(-6))}\n` +
              `stderr: ${stderr.slice(-2000)}`,
          );
        }
        await new Promise((r) => setTimeout(r, 200));
      }

      // The card carries the allowKey the Always-allow flow mirrors back
      // into bot.alwaysAllow, and offers Allow / Deny / Always allow.
      expect(card.card.allowKey).toBe(`ask_bot:${helper.id}`);
      expect(card.card.options).toEqual(["Allow", "Deny", "Always allow"]);
      expect(card.card.title).toContain("@Asker");
      expect(card.card.title).toContain("@Helper");

      // Allow → B runs, A's reply folds the peer reply, channel mirrors both
      const allow = await api(
        "POST",
        `/api/bots/${asker.id}/respond`,
        { requestId: card.card.requestId, behavior: "allow" },
      );
      expect(allow.status).toBe(200);

      const settledDeadline = Date.now() + 25_000;
      let finalAsker: any;
      let finalHelper: any;
      for (;;) {
        const state = (await api("GET", "/api/bots")).body;
        finalAsker = state.bots.find((b: any) => b.id === asker.id);
        finalHelper = state.bots.find((b: any) => b.id === helper.id);
        const peerFolded = finalAsker.messages.findLast(
          (m: any) => m.kind === "text" && m.role === "bot",
        )?.text?.includes("peer says:");
        const helperReplied = finalHelper.messages.some(
          (m: any) => m.role === "bot" && m.kind === "text" && m.text?.includes("hello from fake acp"),
        );
        if (peerFolded && helperReplied && !finalHelper.busy && !finalAsker.busy) break;
        if (Date.now() > settledDeadline) {
          throw new Error(
            `B never ran after allow\n` +
              `asker tail: ${JSON.stringify(finalAsker.messages.slice(-8))}\n` +
              `helper tail: ${JSON.stringify(finalHelper.messages.slice(-6))}\n` +
              `stderr: ${stderr.slice(-2000)}`,
          );
        }
        await new Promise((r) => setTimeout(r, 250));
      }
    },
    60_000,
  );

  it("refuses ask_bot with a denial chip and never starts B when the user denies", async () => {
    const seeded = (await api("GET", "/api/bots")).body.bots[0];
    await api("PATCH", `/api/bots/${seeded.id}`, { hidden: true });
    const selection = { instanceId: "grok", model: "fake-model" };
    const helper = (await api("POST", "/api/bots")).body.bot;
    await api("PATCH", `/api/bots/${helper.id}`, { name: "Helper", modelSelection: selection });
    const asker = (await api("POST", "/api/bots")).body.bot;
    await api("PATCH", `/api/bots/${asker.id}`, {
      name: "Asker",
      modelSelection: selection,
      approvePeerComms: true,
    });

    const send = await api("POST", `/api/bots/${asker.id}/messages`, { text: "hey @Helper do not allow" });
    expect(send.status).toBe(202);

    let askerBot: any;
    let helperBot: any;
    let card: any;
    const cardDeadline = Date.now() + 20_000;
    for (;;) {
      const state = (await api("GET", "/api/bots")).body;
      askerBot = state.bots.find((b: any) => b.id === asker.id);
      helperBot = state.bots.find((b: any) => b.id === helper.id);
      card = askerBot.messages.find(
        (m: any) => m.kind === "options" && m.card?.requestId && m.card?.tool === "ask_bot",
      );
      if (card) break;
      if (Date.now() > cardDeadline) {
        throw new Error(
          `deny test: card never appeared\nasker tail: ${JSON.stringify(askerBot.messages.slice(-6))}\nstderr: ${stderr.slice(-2000)}`,
        );
      }
      await new Promise((r) => setTimeout(r, 200));
    }

    const deny = await api(
      "POST",
      `/api/bots/${asker.id}/respond`,
      { requestId: card.card.requestId, behavior: "deny" },
    );
    expect(deny.status).toBe(200);

    // The harness returns {error:"denied by user"} to the agents proxy,
    // which wraps it as "Couldn't reach that bot: denied by user" and
    // returns it to A's agent. A's final assistant text carries that
    // signal — wait for A's turn to settle with it.
    const settledDeadline = Date.now() + 20_000;
    for (;;) {
      const state = (await api("GET", "/api/bots")).body;
      askerBot = state.bots.find((b: any) => b.id === asker.id);
      helperBot = state.bots.find((b: any) => b.id === helper.id);
      const finalText = askerBot.messages.findLast(
        (m: any) => m.role === "bot" && m.kind === "text" && m.text,
      );
      if (finalText?.text?.includes("denied by user") && !askerBot.busy) break;
      if (Date.now() > settledDeadline) {
        throw new Error(
          `deny test: denial didn't reach A\nasker tail: ${JSON.stringify(askerBot.messages.slice(-8))}\nstderr: ${stderr.slice(-2000)}`,
        );
      }
      await new Promise((r) => setTimeout(r, 200));
    }

    // B must not have started: no inbound user message, no depth-1 reply.
    // A generic text search on role:"bot" kind:"text" can match an older
    // scripted greeting, so check for the actual happy-turn reply text
    // and the inbound user text from A's exchange.
    expect(helperBot.busy).toBeFalsy();
    expect(
      helperBot.messages.some((m: any) => m.role === "user" && m.kind === "text"),
    ).toBe(false);
    expect(
      helperBot.messages.some(
        (m: any) =>
          m.role === "bot" && m.kind === "text" && m.text?.includes("hello from fake acp"),
      ),
    ).toBe(false);
  }, 50_000);

  it("finishes a peer turn without recursive messaging", async () => {
    const seeded = (await api("GET", "/api/bots")).body.bots[0];
    await api("PATCH", `/api/bots/${seeded.id}`, { hidden: true });
    const selection = { instanceId: "grok", model: "fake-model" };
    const askerSelection = { instanceId: "askerDelegate", model: "fake-model" };
    const helper = (await api("POST", "/api/bots")).body.bot;
    await api("PATCH", `/api/bots/${helper.id}`, { name: "Helper", modelSelection: selection });
    const asker = (await api("POST", "/api/bots")).body.bot;
    await api("PATCH", `/api/bots/${asker.id}`, { name: "Asker", modelSelection: askerSelection });

    const send = await api("POST", `/api/bots/${asker.id}/messages`, { text: "delegate this to @Helper please" });
    expect(send.status).toBe(202);

    // Wait for B's depth-1 turn to settle and write its reply
    const deadline = Date.now() + 30_000;
    let helperBot: any;
    for (;;) {
      const state = (await api("GET", "/api/bots")).body;
      helperBot = state.bots.find((b: any) => b.id === helper.id);
      // Match the actual reply text — the greeting on the seeded bot
      // matches `role:"bot" kind:"text"` too, so a generic text search
      // would break before B even runs.
      const reply = helperBot.messages.find(
        (m: any) => m.role === "bot" && m.kind === "text" && m.text?.includes("hello from fake acp"),
      );
      if (reply && !helperBot.busy) break;
      if (Date.now() > deadline) {
        throw new Error(
          `B never replied. helper tail: ${JSON.stringify(helperBot.messages.slice(-6))}\nstderr: ${stderr.slice(-2000)}`,
        );
      }
      await new Promise((r) => setTimeout(r, 250));
    }

    const reply = helperBot.messages.findLast(
      (m: any) => m.role === "bot" && m.kind === "text" && m.text?.includes("hello from fake acp"),
    );
    expect(reply.text).toContain("hello from fake acp");
    expect(reply.text).not.toContain("one hop");
    expect(reply.text).not.toContain("peer error");
  }, 45_000);
  // A peer turn's approval card lands on the TARGET's thread, because that is
  // where the turn runs. The asking bot's own 1:1 is where the human is
  // actually sitting, and it used to show "Messaged @X" and nothing else for
  // up to four minutes before reporting a timeout.
  it(
    "tells the asking conversation that the peer is blocked on a card",
    async () => {
      const gatekeeper = (await api("POST", "/api/bots")).body.bot;
      await api("PATCH", `/api/bots/${gatekeeper.id}`, {
        name: "Gatekeeper",
        section: "ApprovalScope",
        // new bots default to Auto; this peer needs Ask mode so its
        // permission request raises a card instead of auto-approving
        autoApprove: false,
        modelSelection: { instanceId: "helperPermission", model: "fake-model" },
      });
      const prober = (await api("POST", "/api/bots")).body.bot;
      await api("PATCH", `/api/bots/${prober.id}`, {
        name: "Prober",
        section: "ApprovalScope",
        modelSelection: { instanceId: "grok", model: "fake-model" },
      });

      const send = await api("POST", `/api/bots/${prober.id}/messages`, { text: "hey @Gatekeeper ping" });
      expect(send.status).toBe(202);

      let card: any;
      const deadline = Date.now() + 25_000;
      for (;;) {
        const state = (await api("GET", "/api/bots")).body;
        const proberBot = state.bots.find((b: any) => b.id === prober.id);
        const gateBot = state.bots.find((b: any) => b.id === gatekeeper.id);
        card = gateBot.messages.find((m: any) => m.kind === "options" && m.card?.requestId && !m.card?.answered);
        const heardAboutIt = proberBot.messages.some(
          (m: any) => m.kind === "activity" && /Gatekeeper[\s\S]*approval/i.test(m.tool?.name ?? ""),
        );
        if (card && heardAboutIt) break;
        if (Date.now() > deadline) {
          throw new Error(
            `asking thread never heard about the peer's card
` +
              `prober tail: ${JSON.stringify(proberBot.messages.slice(-8))}
` +
              `gatekeeper tail: ${JSON.stringify(gateBot.messages.slice(-6))}
` +
              `stderr: ${stderr.slice(-2000)}`,
          );
        }
        await new Promise((r) => setTimeout(r, 200));
      }

      // answer it so the pair settles and leaves nothing hanging behind us
      const allow = await api("POST", `/api/bots/${gatekeeper.id}/respond`, {
        requestId: card.card.requestId,
        behavior: "allow",
      });
      expect(allow.status).toBe(200);

      const settle = Date.now() + 25_000;
      for (;;) {
        const state = (await api("GET", "/api/bots")).body;
        const proberBot = state.bots.find((b: any) => b.id === prober.id);
        const gateBot = state.bots.find((b: any) => b.id === gatekeeper.id);
        if (!proberBot.busy && !gateBot.busy) break;
        if (Date.now() > settle) throw new Error(`pair never settled. stderr: ${stderr.slice(-2000)}`);
        await new Promise((r) => setTimeout(r, 250));
      }
    },
    45_000,
  );

  // Every card in the peer turn used to send its own chip back to the asker,
  // so a turn that stops twice reported "waiting on your approval" twice.
  it(
    "tells the asking conversation once, however many cards the peer raises",
    async () => {
      const doorman = (await api("POST", "/api/bots")).body.bot;
      await api("PATCH", `/api/bots/${doorman.id}`, {
        name: "Doorman",
        section: "TwoCardScope",
        // new bots default to Auto; this peer needs Ask mode so its
        // permission requests raise cards instead of auto-approving
        autoApprove: false,
        modelSelection: { instanceId: "helperPermissionTwice", model: "fake-model" },
      });
      const knocker = (await api("POST", "/api/bots")).body.bot;
      await api("PATCH", `/api/bots/${knocker.id}`, {
        name: "Knocker",
        section: "TwoCardScope",
        modelSelection: { instanceId: "grok", model: "fake-model" },
      });

      expect((await api("POST", `/api/bots/${knocker.id}/messages`, { text: "hey @Doorman ping" })).status).toBe(202);

      const waitingChips = (bot: any) =>
        bot.messages.filter((m: any) => /waiting on your approval/i.test(m.tool?.name ?? ""));
      const openCard = async (why: string) => {
        const deadline = Date.now() + 25_000;
        for (;;) {
          const state = (await api("GET", "/api/bots")).body;
          const doorBot = state.bots.find((b: any) => b.id === doorman.id);
          const card = doorBot.messages.find((m: any) => m.kind === "options" && m.card?.requestId && !m.card?.answered);
          if (card) return card;
          if (Date.now() > deadline) {
            throw new Error(`${why}
doorman tail: ${JSON.stringify(doorBot.messages.slice(-6))}
stderr: ${stderr.slice(-2000)}`);
          }
          await new Promise((r) => setTimeout(r, 200));
        }
      };

      const first = await openCard("peer never raised its first card");
      expect((await api("POST", `/api/bots/${doorman.id}/respond`, {
        requestId: first.card.requestId,
        behavior: "allow",
      })).status).toBe(200);

      const second = await openCard("peer never raised its second card");
      expect(second.card.requestId).not.toBe(first.card.requestId);
      const knockerBot = (await api("GET", "/api/bots")).body.bots.find((b: any) => b.id === knocker.id);
      expect(waitingChips(knockerBot)).toHaveLength(1);

      // answer it so the pair settles and leaves nothing hanging behind us
      expect((await api("POST", `/api/bots/${doorman.id}/respond`, {
        requestId: second.card.requestId,
        behavior: "allow",
      })).status).toBe(200);
      const done = Date.now() + 25_000;
      for (;;) {
        const state = (await api("GET", "/api/bots")).body;
        const pair = [knocker.id, doorman.id].map((id) => state.bots.find((b: any) => b.id === id));
        if (pair.every((b: any) => !b.busy)) break;
        if (Date.now() > done) throw new Error(`pair never settled. stderr: ${stderr.slice(-2000)}`);
        await new Promise((r) => setTimeout(r, 250));
      }
    },
    60_000,
  );

  it(
    "keeps channel replies off the solo chat unread dot",
    async () => {
      const selection = { instanceId: "roomHappy", model: "fake-model" };
      const first = (await api("POST", "/api/bots")).body.bot;
      const second = (await api("POST", "/api/bots")).body.bot;
      await api("PATCH", `/api/bots/${first.id}`, { name: "Room One", modelSelection: selection });
      await api("PATCH", `/api/bots/${second.id}`, { name: "Room Two", modelSelection: selection });
      const room = (await api("POST", "/api/groups", {
        name: "Unread routing room",
        memberIds: [first.id, second.id],
        setup: { bulletin: "", defaultResponder: { kind: "everyone" } },
      })).body.group;

      try {
        expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "everyone introduce yourselves in one line" })).status).toBe(202);

        const deadline = Date.now() + 30_000;
        let state: any;
        let currentRoom: any;
        for (;;) {
          state = (await api("GET", "/api/bots")).body;
          currentRoom = state.groups.find((group: any) => group.id === room.id);
          const replies = currentRoom.messages.filter((message: any) => message.role === "bot");
          if (replies.length >= 2 && !currentRoom.working) break;
          if (Date.now() > deadline) throw new Error(`channel never settled: ${JSON.stringify(currentRoom.messages.slice(-6))}`);
          await new Promise((resolve) => setTimeout(resolve, 200));
        }

        expect(currentRoom.unread).toBe(true);
        expect(state.bots.find((bot: any) => bot.id === first.id).unread).toBe(false);
        expect(state.bots.find((bot: any) => bot.id === second.id).unread).toBe(false);

        expect((await api("POST", `/api/bots/${first.id}/messages`, { text: "direct reply" })).status).toBe(202);
        await expect.poll(async () => {
          const bot = (await api("GET", "/api/bots")).body.bots.find((candidate: any) => candidate.id === first.id);
          return { busy: bot.busy, unread: bot.unread };
        }, { timeout: 30_000 }).toEqual({ busy: false, unread: true });
      } finally {
        await api("POST", `/api/groups/${room.id}/interrupt`, {}).catch(() => undefined);
        await api("DELETE", `/api/groups/${room.id}`);
        await api("DELETE", `/api/bots/${first.id}`);
        await api("DELETE", `/api/bots/${second.id}`);
      }
    },
    60_000,
  );
});
