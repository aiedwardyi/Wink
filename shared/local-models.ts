export type ProviderKind = "local" | "configured";

/** Destination facts from the active CLI configuration. Never publish URLs or keys. */
export interface ModelDestinations {
  baseUrlLoopback?: boolean;
  providerLoopback?: Record<string, boolean>;
  openAIAuthProviders?: readonly string[];
}

/** Missing and sign-in-required providers bind the engine without granting access. */
export function providerDestination(
  driverKind: string | undefined, id: string, destinations?: ModelDestinations,
): { kind: ProviderKind | null; host: string } | null {
  const route = decodeProviderModel(id);
  if (!route) return driverKind === "claudeAgent" && destinations?.baseUrlLoopback
    ? { kind: "local", host: "anthropic" } : null;
  const { host } = route;
  if (host === "openai") return null;
  if (driverKind === "codex" && destinations?.openAIAuthProviders?.includes(host)) return { kind: null, host };
  const providers = destinations?.providerLoopback;
  if (driverKind === "codex" && providers && Object.hasOwn(providers, host)) {
    return { kind: providers[host] ? "local" : "configured", host };
  }
  const inject = driverKind === "claudeAgent" || driverKind === "codex" || driverKind === "grokAgent";
  return { kind: inject && HOST_BY_ID.has(host) ? "local" : null, host };
}

export interface LocalHost {
  id: string;
  label: string;
  baseUrl: string;
  apiKey?: string;
  apiKeyEnv?: string;
  baseUrlEnv?: string;
}

export const LOCAL_HOSTS: LocalHost[] = [
  { id: "omlx", label: "oMLX", baseUrl: "http://127.0.0.1:8080/v1", apiKey: "omlx" },
  { id: "ollama", label: "Ollama", baseUrl: "http://127.0.0.1:11434/v1", apiKey: "ollama" },
  { id: "local_ollama", label: "Ollama", baseUrl: "http://127.0.0.1:11434/v1", apiKey: "ollama" },
  { id: "exo", label: "EXO", baseUrl: "http://127.0.0.1:52415/v1", apiKey: "exo" },
  { id: "lmstudio", label: "LM Studio", baseUrl: "http://127.0.0.1:1234/v1", apiKey: "lm-studio" },
  { id: "unsloth", label: "Unsloth", baseUrl: "http://127.0.0.1:8888/v1", apiKeyEnv: "UNSLOTH_STUDIO_AUTH_TOKEN" },
  { id: "unsloth_api", label: "Unsloth", baseUrl: "http://127.0.0.1:8888/v1", apiKeyEnv: "UNSLOTH_STUDIO_AUTH_TOKEN" },
];

/** The name a person reads, everywhere: a new version is this one word. */
export const GLIMMER_NAME = "Jennova 0.1";
/** Wink's own AI. Not in LOCAL_HOSTS: it is an engine of its own, never a custom model under the others. */
export const GLIMMER_HOST: LocalHost = { id: "glimmer", label: "Jennova", baseUrl: "http://127.0.0.1:8091/v1", apiKey: "glimmer", baseUrlEnv: "GLIMMER_BASE_URL" };
export const GLIMMER_SERVES = "muse-15";

export const INJECT_SEP = "::";

const HOST_BY_ID = new Map([...LOCAL_HOSTS, GLIMMER_HOST].map((host) => [host.id, host]));
export const LOCAL_MODEL_ID = /^[\w][\w./:+-]*$/;

function decodeProviderModel(id: string | null | undefined): { host: string; model: string } | null {
  if (!id) return null;
  const sep = id.indexOf(INJECT_SEP);
  if (sep <= 0) return null;
  const host = id.slice(0, sep);
  const model = id.slice(sep + INJECT_SEP.length);
  if (!LOCAL_MODEL_ID.test(model)) return null;
  return { host, model };
}

export function decodeInjectId(id: string | null | undefined): { host: string; model: string } | null {
  const route = decodeProviderModel(id);
  return route && HOST_BY_ID.has(route.host) ? route : null;
}

export function localHost(id: string): LocalHost | undefined {
  return HOST_BY_ID.get(id);
}
