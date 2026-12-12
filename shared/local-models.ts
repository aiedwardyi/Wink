export type ProviderKind = "local" | "configured";

// Codex routes named providers independently of ChatGPT. The active config
// establishes the route, while loopback determines how Connect labels it.
export function independentProvider(driverKind: string | undefined, id: string, providerLoopback?: Record<string, boolean>): { kind: ProviderKind; host: string } | null {
  if (driverKind !== "claudeAgent" && driverKind !== "codex" && driverKind !== "grokAgent") return null;
  const route = decodeProviderModel(id);
  if (!route || route.host === "openai") return null;
  if (driverKind === "codex" && providerLoopback && Object.hasOwn(providerLoopback, route.host)) {
    return { kind: providerLoopback[route.host] ? "local" : "configured", host: route.host };
  }
  return HOST_BY_ID.has(route.host) ? { kind: "local", host: route.host } : null;
}

export interface LocalHost {
  id: string;
  label: string;
  baseUrl: string;
  apiKey?: string;
  apiKeyEnv?: string;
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

export const INJECT_SEP = "::";

const HOST_BY_ID = new Map(LOCAL_HOSTS.map((host) => [host.id, host]));
export const LOCAL_MODEL_ID = /^[\w][\w./:+-]*$/;

export function decodeProviderModel(id: string | null | undefined): { host: string; model: string } | null {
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
