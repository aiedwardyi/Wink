// Jennova, Wink's own AI: its server runs on this PC and speaks Anthropic's API,
// so the Claude CLI carries its turns. Its ids keep the first name, Glimmer: saved bots hold them.
import { GLIMMER_HOST, GLIMMER_NAME, GLIMMER_SERVES } from "../../shared/local-models.ts";
import type { ModelCatalog, ProviderDriver } from "../contracts.ts";
import { ClaudeDriver, type ClaudeConfig } from "./claude.ts";
import { encodeInjectId, GLIMMER_WINDOW, glimmerWindow } from "./local-inject.ts";

const DRIVER_KIND = "glimmerAgent";
const SERVED = encodeInjectId(GLIMMER_HOST.id, GLIMMER_SERVES);
const OFF = "Jennova is not running on this PC";

const modelsWith = (contextWindow: number): ModelCatalog => ({
  default: "glimmer-1.5",
  options: [{ id: "glimmer-1.5", label: GLIMMER_NAME, builtOn: "Muse Glimmer 1.5", contextWindow }],
});
export const GLIMMER_MODELS = modelsWith(GLIMMER_WINDOW);

export const GlimmerDriver: ProviderDriver<ClaudeConfig> = {
  driverKind: DRIVER_KIND,
  metadata: { displayName: "Jennova", access: "custom" },
  models: GLIMMER_MODELS,
  decodeConfig: ClaudeDriver.decodeConfig,
  defaultConfig: ClaudeDriver.defaultConfig,

  async create(input) {
    let answers = false;
    let models = GLIMMER_MODELS;
    const ask = async () => {
      const contextWindow = await glimmerWindow({ ...process.env, ...input.environment });
      const before = answers;
      answers = contextWindow !== null;
      if (contextWindow !== null) models = modelsWith(contextWindow);
      return answers !== before;
    };
    let changed = () => {};
    const refreshModels = async () => { await ask(); };
    const refreshForTurn = async () => { if (await ask()) changed(); };
    const modelsReady = refreshModels();
    // The Claude engine already asks the other local servers; its copy here must not ask again.
    const carrier = await ClaudeDriver.create({
      ...input,
      environment: { ...input.environment, OPENMAUSBOT_PROBE_LOCAL_INJECT: "0" },
      config: { ...input.config, tools: ["Bash", "Read", "Edit", "Write"], bare: true },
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
        const { state, reason, version, cliMissing } = await carrier.snapshot(opts);
        return { state, reason, version, cliMissing, authenticated: true };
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
          return carrier.adapter.sendTurn({ ...turn, model: SERVED });
        },
        onEvent: (listener) => carrier.adapter.onEvent((event) => listener({ ...event, provider: DRIVER_KIND, ...(event.type === "turn.completed" ? { cost: 0 } : {}) })),
      },
      dispose: () => carrier.dispose(),
    };
  },
};
