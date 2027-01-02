import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { afterAll, beforeAll, expect, vi } from "vitest";

import { harnessFetch, harnessToken, spawnHarness, stopHarness } from "./harness-auth.ts";
import { freePortBlock } from "./ports.ts";
import { testHome } from "./test-home.ts";

export const engines = [
  { name: "Claude", instanceId: "claude", provider: "claudeAgent", title: "Write" },
  { name: "ChatGPT", instanceId: "codex", provider: "codex", title: "File changes" },
  { name: "Gemini", instanceId: "antigravity", provider: "antigravityAgent", title: "write_to_file" },
  { name: "Grok", instanceId: "grok", provider: "grokAgent", title: "write_file" },
  { name: "Muse", instanceId: "muse", provider: "museAgent", title: "write_file" },
] as const;
export const ideas = ["Cafe portions", "Bean journal", "Menu board"];
type Turn = { threadId: string; turnId: string; cwd: string; text: string; provider: string };
type Row = { id: string; role: string; kind: string; text?: string; card?: { options: string[] } };

export function firstApp(env: Record<string, string> = {}) {
  const home = testHome();
  const desktop = join(home, "Desktop");
  const turns: Turn[] = [];
  const receipts = new Set<string>();
  let child: ReturnType<typeof spawnHarness>;
  let base: string;
  const api = async (path: string, body?: object) => {
    const res = await harnessFetch(base + "/api/" + path, {
      method: body ? "POST" : "GET", body: JSON.stringify(body),
      headers: { "content-type": "application/json", authorization: "Bearer " + await harnessToken(base) },
    });
    if (!res.ok) throw new Error(path + " " + res.status + " " + await res.text());
    return res.json() as Promise<any>;
  };
  beforeAll(async () => {
    const data = join(home, ".orbit");
    mkdirSync(data, { recursive: true });
    mkdirSync(desktop);
    writeFileSync(join(desktop, "winter-menu.pdf"), "");
    const instances = Object.fromEntries(engines.map(({ instanceId, provider }) => [instanceId, { driver: provider }]));
    writeFileSync(join(data, "config.json"), JSON.stringify({ instances, profile: { name: "Jun" } }));
    const port = await freePortBlock([0, 1]);
    base = "http://127.0.0.1:" + port;
    const root = resolve(import.meta.dirname, "../..");
    child = spawnHarness(process.execPath, ["--import", new URL("./first-app-hook.ts", import.meta.url).href, join(root, "server", "index.ts")], {
      cwd: root,
      env: {
        ...Object.fromEntries(["PATH", "PATHEXT", "SystemRoot", "SystemDrive", "windir", "ComSpec"].map(key => [key, process.env[key]])),
        HOME: home, USERPROFILE: home, OMB_DATA_DIR: data, OMB_PORT: String(port), OMB_DESKTOP_DIR: desktop,
        OMB_DOWNLOADS_DIR: join(home, "Downloads"), ORBIT_REMOTE_AUTO: "0", ORBIT_RELAY: "0", ORBIT_NO_WSL: "1", TEST_READS_PICTURES: "1", ...env,
      },
    });
    child.stdout!.resume();
    let stderr = "";
    child.stderr!.on("data", chunk => { stderr += chunk; });
    child.on("message", (m: Turn & { receipt?: string }) => {
      if (m.turnId) turns.push(m);
      if (m.receipt) receipts.add(m.receipt);
    });
    await vi.waitFor(async () => {
      if (child.exitCode !== null) throw new Error(stderr.slice(-2000));
      expect((await harnessFetch(base + "/api/health")).ok).toBe(true);
    }, { timeout: 45_000 });
  });
  afterAll(() => stopHarness(child));

  async function chat({ name, instanceId, provider, title }: typeof engines[number]) {
    const modelSelection = { instanceId, model: provider + "-1" };
    const { id, threadId } = (await api("bots", { name: "Jun", modelSelection })).bot;
    const find = async () => (await api("bots?messages=100")).bots.find((bot: { id: string }) => bot.id === id);
    const rows = async (): Promise<Row[]> => (await find()).messages;
    const send = (text: string, extra = {}) => api("bots/" + id + "/messages", { threadId, text, ...extra });
    const start = async () => {
      const index = await vi.waitFor(() => {
        const at = turns.findIndex(turn => turn.threadId === threadId);
        expect(at, JSON.stringify(turns.map(t => t.provider))).toBeGreaterThanOrEqual(0);
        return at;
      }, { timeout: 15_000 });
      const turn = turns.splice(index, 1)[0]!;
      expect(turn.provider).toBe(provider);
      const emit = async (...events: object[]) => {
        const receipt = randomUUID();
        child.send({ turnId: turn.turnId, events, receipt });
        await vi.waitFor(() => expect(receipts.delete(receipt)).toBe(true));
      };
      await emit({ type: "turn.started" });
      const end = async () => {
        await emit({ type: "turn.completed", ok: true });
        await vi.waitFor(async () => expect((await find()).busy).toBeFalsy(), { timeout: 15_000 });
      };
      return { ...turn, emit, end };
    };
    const offer = async () => {
      const turn = await start();
      await api("internal/ask-user", {
        fromBotId: id, fromThreadId: threadId, question: "Which app?",
        choices: ideas.map((label, i) => ({ label, detail: ["Scale a pour", "Remember roasts", "Plan specials"][i] })),
      });
      await turn.end();
      const card = await vi.waitFor(async () => {
        const cards = (await rows()).filter(m => m.kind === "options");
        expect(cards).toHaveLength(1);
        return cards[0]!;
      });
      expect(card.card?.options).toEqual(ideas);
      return { text: turn.text, cardId: card.id };
    };
    const build = async () => {
      const { text, cwd, emit, end } = await start();
      expect(resolve(cwd).startsWith(home + sep)).toBe(true);
      const path = join(cwd, "portions.html");
      const writes = ["Claude", "ChatGPT", "Grok"].includes(name) ? [path] : undefined;
      const write = async (grams: number, more = "") => {
        const itemId = randomUUID();
        await emit({ type: "item.started", itemType: "tool", title, itemId, writes: name === "ChatGPT" ? writes : undefined });
        writeFileSync(path, `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>Cafe portions</title></head><body>
<h1>Jun's cafe</h1><button type="button">Add cup</button><p id="count">Cups 0</p><p>${grams} g per cup</p>${more}
<script>let cups=0;document.querySelector("button").onclick=()=>document.querySelector("#count").textContent="Cups "+ ++cups</script></body></html>`);
        await emit({ type: "item.completed", itemType: "tool", ok: true, itemId, writes });
      };
      const say = (line: string, last: boolean) => ({
        type: "item.completed", itemType: "assistant_text", itemId: randomUUID(), text: line,
        summarized: !last && name === "Claude", phase: name === "ChatGPT" ? last ? "final_answer" : "commentary" : undefined, last,
      });
      const link = "[Cafe portions](" + path + ")";
      const review = () => emit(say(name === "Claude" ? "Checking portions." : "Checking " + link + ".", false),
        { type: "item.started", itemType: "tool", title: "Read", itemId: "review" });
      const finish = async () => {
        await emit({ type: "item.completed", itemType: "tool", itemId: "review", ok: true }, say("Try Add cup in " + link + ".", true));
        await end();
      };
      return { text, write, review, finish };
    };
    return { id, threadId, send, rows, start, offer, build };
  }
  return { chat, api, desktop, origin: () => base };
}
