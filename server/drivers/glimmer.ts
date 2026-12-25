// Jennova, Wink's own AI: its server runs on this PC and speaks Anthropic's API,
// so the Claude CLI carries its turns. Its ids keep the first name, Glimmer: saved bots hold them.
import { join } from "node:path";
import { GLIMMER_HOST, GLIMMER_NAME, GLIMMER_SERVES } from "../../shared/local-models.ts";
import { DATA_DIR, scrubbedEnv } from "../config.ts";
import { newEventId, type ModelCatalog, type ProviderDriver, type RuntimeEvent, type RuntimeEventListener } from "../contracts.ts";
import { augmentedPath } from "../env-path.ts";
import { ClaudeDriver, type ClaudeConfig } from "./claude.ts";
import { checkCliVersion } from "./cli-version.ts";
import { encodeInjectId, GLIMMER_CHAT_SHARE, GLIMMER_WINDOW, glimmerWindow } from "./local-inject.ts";

const DRIVER_KIND = "glimmerAgent";
const SERVED = encodeInjectId(GLIMMER_HOST.id, GLIMMER_SERVES);
const OFF = "Jennova is not running on this PC";

// Her server takes text only, and one picture in the session fails every turn after it.
const UNSEEN = ["png", "jpg", "jpeg", "gif", "webp"].map((type) => `Read(//**/*.${type})`);

/** The CLI's own error lines, without the name of the program that carries her or advice about its settings. */
const inHerName = (message: string) => /\bECONN\w+|\bConnection(?:Refused|Closed)\b|\b(?:fetch failed|socket hang up)\b/.test(message) ? OFF : message
  .replace(/ To configure this behavior, set the \w+ environment variable\./, "")
  .replace(/\b(?:Claude(?: Code)?|Anthropic)\b/gi, "Jennova");

const modelsWith = (contextWindow: number): ModelCatalog => ({
  default: "glimmer-1.5",
  options: [{ id: "glimmer-1.5", label: GLIMMER_NAME, builtOn: "Muse Glimmer 1.5", contextWindow }],
});
export const GLIMMER_MODELS = modelsWith(GLIMMER_WINDOW);

// The CLI shortens a chat 33,000 tokens before the window it is told, so it is told a larger one than the server has.
const room = (contextWindow: number) => ({
  CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(Math.floor(contextWindow * GLIMMER_CHAT_SHARE) + 33_000),
  CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS: String(Math.floor(contextWindow / 8)),
  BASH_MAX_OUTPUT_LENGTH: String(Math.floor((contextWindow * 3) / 8)),
});

export const GlimmerDriver: ProviderDriver<ClaudeConfig> = {
  driverKind: DRIVER_KIND,
  metadata: { displayName: "Jennova", access: "custom" },
  models: GLIMMER_MODELS,
  decodeConfig: ClaudeDriver.decodeConfig,
  defaultConfig: ClaudeDriver.defaultConfig,

  async create(input) {
    const environment = {
      ...input.environment,
      // The Claude engine already asks the other local servers; its copy here must not ask again.
      OPENMAUSBOT_PROBE_LOCAL_INJECT: "0",
      // Without these two the CLI calls home every turn and opens the owner's sign-in.
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      CLAUDE_CONFIG_DIR: join(DATA_DIR, "glimmer"),
      CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS: "1",
      // Its own number keeps a turn silent for three minutes after her server died.
      CLAUDE_CODE_MAX_RETRIES: "1",
      ...room(GLIMMER_WINDOW),
    };
    const running = new Set<string>();
    const owed = new Set<string>();
    const listeners = new Set<RuntimeEventListener>();
    let answers = false;
    let models = GLIMMER_MODELS;
    const ask = async () => {
      const contextWindow = await glimmerWindow({ ...process.env, ...input.environment });
      // busy with a turn it can be late; a server that is gone refuses at once
      if (contextWindow === undefined && running.size) return false;
      const before = answers;
      answers = typeof contextWindow === "number";
      if (typeof contextWindow === "number") {
        models = modelsWith(contextWindow);
        Object.assign(environment, room(contextWindow));
      }
      return answers !== before;
    };
    let changed = () => {};
    const refreshModels = async () => { await ask(); };
    const refreshForTurn = async () => { if (await ask()) changed(); };
    const modelsReady = refreshModels();
    const carrier = await ClaudeDriver.create({
      ...input,
      environment,
      config: { ...input.config, tools: ["Bash", "Read", "Edit", "Write"], disallowedTools: UNSEEN, bare: true },
    });
    const tell = (event: RuntimeEvent) => { for (const listener of listeners) listener({ ...event, provider: DRIVER_KIND }); };
    carrier.adapter.onEvent((event) => {
      const { threadId } = event;
      if (event.type === "turn.started") running.add(threadId);
      if (event.type === "item.completed" && event.itemType === "assistant_text" && event.text.trim()) owed.delete(threadId);
      if (event.type === "runtime.error") return tell({ ...event, message: inHerName(event.message) });
      if (event.type !== "turn.completed") return tell(event);
      running.delete(threadId);
      const silent = owed.delete(threadId) && event.ok;
      if (silent) {
        const { provider, turnId, createdAt } = event;
        tell({ eventId: newEventId(), provider, threadId, turnId, createdAt, type: "runtime.error", message: "Jennova stopped this reply on its own" });
      }
      // Its thoughts and its answer go back to it with the next message.
      const prompt = event.prompt && { prompt: { ...event.prompt, last: event.prompt.last + (event.usage?.output ?? 0) } };
      tell({ ...event, ...prompt, ok: event.ok && !silent, cost: 0 });
    });
    return {
      instanceId: input.instanceId,
      driverKind: DRIVER_KIND,
      displayName: input.displayName,
      enabled: input.enabled,
      get models() { return models; },
      modelsReady,
      refreshModels,
      refreshWindow: refreshForTurn,
      onServerChanged: (listener) => { changed = listener; },
      hidden: () => !answers,
      async snapshot(opts) {
        if (!answers) return { state: "unavailable", reason: OFF };
        const { version, failure } = await checkCliVersion(input.config.cli, { timeout: 8000, env: scrubbedEnv({ ...process.env, ...environment, PATH: augmentedPath() }) }, opts?.rescan, "all");
        return { ...(failure ?? { state: "available", version }), authenticated: true };
      },
      adapter: {
        ...carrier.adapter,
        provider: DRIVER_KIND,
        // Wink's tools and the text about them alone are longer than its room.
        capabilities: {
          ...carrier.adapter.capabilities, effortLevels: ["low", "medium", "high", "xhigh"], images: false, rateLimits: false, ownToolsOnly: true,
          agentsMcp: false, composioMcp: false, phoneMcp: false, browserMcp: false, computerMcp: false, localComputerMcp: false,
        },
        async sendTurn(turn) {
          // The CLI would retry a dead server for three minutes.
          await refreshForTurn();
          if (!answers) throw new Error(OFF);
          if (turn.typed) owed.add(turn.threadId);
          else owed.delete(turn.threadId);
          return carrier.adapter.sendTurn({ ...turn, model: SERVED });
        },
        onEvent: (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
      dispose: () => carrier.dispose(),
    };
  },
};
