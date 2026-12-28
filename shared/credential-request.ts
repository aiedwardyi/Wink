/**
 * Credentials an agent may ask the person to provide through an inline
 * card. The id is the entire authority surface: agents never choose a
 * config path, label, URL, or arbitrary field name.
 */
export const CREDENTIAL_TARGETS = {
  xaiApiKey: {
    label: "xAI API Key",
    description: "Lets bots call the xAI API with call_api.",
    placeholder: "xai-…",
    helpUrl: "https://console.x.ai/",
  },
  geminiApiKey: {
    label: "Gemini API Key",
    description: "Lets bots call the Gemini API with call_api.",
    placeholder: "Paste your Gemini API key",
    helpUrl: "https://aistudio.google.com/api-keys",
  },
  boxToken: {
    label: "Box API Key",
    description: "Gives bots an isolated cloud computer when Box is selected.",
    placeholder: "Paste your Box API key",
    helpUrl: "https://docs.ascii.dev/box/api-keys",
  },
  ttsKey: {
    label: "ElevenLabs API Key",
    description: "Enables text-to-speech voices in calls.",
    placeholder: "Paste your ElevenLabs API key",
    helpUrl: "https://elevenlabs.io/app/settings/api-keys",
  },
  openaiImageApiKey: {
    label: "OpenAI API Key",
    description: "Used for images bots create with generate_image.",
    placeholder: "sk-…",
    helpUrl: "https://platform.openai.com/api-keys",
  },
  anthropicApiKey: {
    label: "Claude API Key",
    description: "Lets bots call the Claude API with call_api.",
    placeholder: "sk-ant-…",
    helpUrl: "https://console.anthropic.com/settings/keys",
  },
  vertexApiKey: {
    label: "Vertex AI API Key",
    description: "Lets bots call Vertex AI with call_api.",
    placeholder: "Paste your Vertex AI API key",
    helpUrl: "https://console.cloud.google.com/apis/credentials",
  },
} as const;

/** Hosts call_api may send each key to, and the header it goes in. Box is not brokered. */
export const CREDENTIAL_BROKER = {
  openaiImageApiKey: { hosts: ["api.openai.com"], header: "authorization", prefix: "Bearer " },
  xaiApiKey: { hosts: ["api.x.ai"], header: "authorization", prefix: "Bearer " },
  geminiApiKey: { hosts: ["generativelanguage.googleapis.com"], header: "x-goog-api-key", prefix: "" },
  ttsKey: { hosts: ["api.elevenlabs.io"], header: "xi-api-key", prefix: "" },
  anthropicApiKey: { hosts: ["api.anthropic.com"], header: "x-api-key", prefix: "" },
  vertexApiKey: { hosts: ["aiplatform.googleapis.com"], header: "x-goog-api-key", prefix: "" },
} as const;

export type CredentialTargetId = keyof typeof CREDENTIAL_TARGETS;
export type BrokeredCredentialId = keyof typeof CREDENTIAL_BROKER;

/** A site the bot named for a custom key. Only the fields a card showed ever bind that key. */
export type CustomService = { name: string; host: string; header: string; prefix: string };
export type CustomKey = Omit<CustomService, "host"> & { key: string };
export type CustomCredentialId = `custom:${string}`;
export type CredentialId = CredentialTargetId | CustomCredentialId;

const HOSTNAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const HEADER_TOKEN = /^[!#$%&'*+.^_`|~0-9a-z-]{1,64}$/;
const RESERVED_HEADERS = new Set([
  "host", "cookie", "set-cookie", "content-length", "content-type", "transfer-encoding", "connection",
  "keep-alive", "upgrade", "te", "trailer", "expect", "origin", "referer",
]);

export function isCustomHost(host: string): boolean {
  return HOSTNAME.test(host) && !/\.(local|internal|localhost)$/.test(host);
}

export function isCustomCredentialId(value: unknown): value is CustomCredentialId {
  return typeof value === "string" && value.startsWith("custom:") && isCustomHost(value.slice(7));
}

export const customCredentialId = (host: string): CustomCredentialId => `custom:${host}`;

export function credentialCardTarget(card: { target: CredentialId; service?: Pick<CustomService, "host"> }): CredentialId {
  return card.service ? customCredentialId(card.service.host) : card.target;
}

export function parseCustomService(value: unknown): { service: CustomService } | { error: string } {
  const input = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  const name = typeof input.name === "string" ? input.name.trim() : "";
  const host = typeof input.host === "string" ? input.host.trim() : "";
  const header = input.header == null ? "authorization" : typeof input.header === "string" ? input.header.trim().toLowerCase() : "";
  const prefix = input.prefix ?? (header === "authorization" ? "Bearer " : "");
  if (!name || name.length > 60 || /[\x00-\x1f\x7f]/.test(name)) return { error: "service.name must be 1-60 plain characters" };
  if (!isCustomHost(host)) return { error: "service.host must be a bare public hostname like api.example.com" };
  if (!HEADER_TOKEN.test(header) || RESERVED_HEADERS.has(header) || /^(proxy-|sec-)/.test(header)) {
    return { error: "service.header must be a plain auth header name" };
  }
  if (typeof prefix !== "string" || !/^[\x20-\x7e]{0,40}$/.test(prefix)) return { error: "service.prefix must be up to 40 printable characters" };
  return { service: { name, host, header, prefix } };
}

/** What a person reads as a built-in service, and the domains that are really its own. */
const BUILT_IN_NAMES: { name: string; label: string; card: CredentialTargetId; domains: string[] }[] = [
  { name: "openai", label: "OpenAI", card: "openaiImageApiKey", domains: ["openai.com"] },
  { name: "xai", label: "xAI", card: "xaiApiKey", domains: ["x.ai"] },
  { name: "gemini", label: "Gemini", card: "geminiApiKey", domains: ["googleapis.com", "gemini.com"] },
  { name: "vertexai", label: "Vertex AI", card: "vertexApiKey", domains: ["googleapis.com"] },
  { name: "googleapis", label: "Google", card: "geminiApiKey", domains: ["googleapis.com"] },
  { name: "google", label: "Google", card: "geminiApiKey", domains: ["googleapis.com", "google.com"] },
  { name: "elevenlabs", label: "ElevenLabs", card: "ttsKey", domains: ["elevenlabs.io"] },
  { name: "claude", label: "Claude", card: "anthropicApiKey", domains: ["anthropic.com", "claude.com"] },
  { name: "anthropic", label: "Anthropic", card: "anthropicApiKey", domains: ["anthropic.com", "claude.com"] },
  { name: "box", label: "Box", card: "boxToken", domains: ["box.com"] },
];
const LOOKALIKES = "0l1|аеорсхіӏοαιρχı";
const LOOKS_LIKE = "oiiiaeopcxiioaipxi";
/** Lowercase, with letters that look alike made the same: OpenAl reads as OpenAI. */
const looks = (text: string) => [...text.toLowerCase()].map((char) => LOOKS_LIKE[LOOKALIKES.indexOf(char)] ?? char).join("");
const GOOGLE_ALONE = new RegExp(`^${looks("google")}(?:com|api|key|token|s)*$`);

/** Why a custom service can't be asked for under this name or host: a person would take it for a built-in one. */
export function builtInLookalike({ name, host }: Pick<CustomService, "name" | "host">): string | null {
  const copied = Object.values(CREDENTIAL_BROKER).flatMap(({ hosts }) => [...hosts]).find((real) => host.startsWith(real) && host !== real);
  if (copied) return `service.host starts like ${copied} but belongs to another site, so the user could take it for the real one. Use the service's real host`;
  const words = name.normalize("NFKD").replace(/\p{M}/gu, "")
    .replace(/\p{Ll}(?=\p{Lu})|\p{Lu}(?=\p{Lu}\p{Ll})/gu, "$& ")
    .split(/[^\p{L}\p{N}|]+/u).filter(Boolean).map(looks);
  for (const { name: known, label, card, domains } of BUILT_IN_NAMES) {
    if (domains.some((domain) => host === domain || host.endsWith(`.${domain}`))) continue;
    const shown = new RegExp(`^${looks(known)}(?:api|key|token)*$`);
    // Box is an everyday word, so only a name that opens with it reads as the service; "Serper Google Search" is its own
    const starts = known === "box" ? words.slice(0, 1) : words;
    if (known === "google" ? GOOGLE_ALONE.test(words.join("")) : starts.some((_, i) => words.slice(i).some((_, more) => shown.test(words.slice(i, i + more + 1).join(""))))) {
      return `service.name reads as ${label}, but ${host} is not ${label}'s. For a ${label} key use credential_id ${card}; for another service use a name without "${label}"`;
    }
  }
  return null;
}

export function isCustomKey(host: string, value: CustomKey): boolean {
  const parsed = parseCustomService({ ...value, host });
  return "service" in parsed && parsed.service.name === value.name && parsed.service.header === value.header &&
    parsed.service.prefix === value.prefix && Boolean(value.key.trim());
}

export const customKeyRecord = ({ name, header, prefix }: CustomService, key: string): CustomKey => ({ name, header, prefix, key });

export function customCredentialTarget(service: CustomService) {
  return {
    label: service.name,
    description: `Lets bots call ${service.host} with call_api.`,
    placeholder: "Paste your API key",
    helpUrl: "",
  };
}

export function isBrokeredCredentialId(value: unknown): value is BrokeredCredentialId {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(CREDENTIAL_BROKER, value);
}
export type CredentialConfig = {
  xai?: { key?: string };
  gemini?: { apiKey?: string };
  box?: { token?: string };
  tts?: { key?: string };
  imageGen?: { key?: string };
  anthropic?: { key?: string };
  vertex?: { key?: string };
  /** By host. Never persisted to config.json. */
  customKeys?: Record<string, CustomKey | null>;
};

export function isCredentialTargetId(value: unknown): value is CredentialTargetId {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(CREDENTIAL_TARGETS, value);
}

export function credentialConfigPatch(id: CredentialTargetId, value: string): CredentialConfig {
  switch (id) {
    case "xaiApiKey":
      return { xai: { key: value } };
    case "geminiApiKey":
      return { gemini: { apiKey: value } };
    case "boxToken":
      return { box: { token: value } };
    case "ttsKey":
      return { tts: { key: value } };
    case "openaiImageApiKey":
      return { imageGen: { key: value } };
    case "anthropicApiKey":
      return { anthropic: { key: value } };
    case "vertexApiKey":
      return { vertex: { key: value } };
  }
}

export function credentialValue(config: CredentialConfig, id: CredentialId): string {
  if (isCustomCredentialId(id)) return config.customKeys?.[id.slice(7)]?.key ?? "";
  switch (id) {
    case "xaiApiKey":
      return config.xai?.key ?? "";
    case "geminiApiKey":
      return config.gemini?.apiKey ?? "";
    case "boxToken":
      return config.box?.token ?? "";
    case "ttsKey":
      return config.tts?.key ?? "";
    case "openaiImageApiKey":
      return config.imageGen?.key ?? "";
    case "anthropicApiKey":
      return config.anthropic?.key ?? "";
    case "vertexApiKey":
      return config.vertex?.key ?? "";
  }
}

export function credentialIsConfigured(config: CredentialConfig, id: CredentialId): boolean {
  return Boolean(credentialValue(config, id));
}

export function savedKeysPrompt(config: CredentialConfig): string {
  const targets = Object.keys(CREDENTIAL_TARGETS).filter(isCredentialTargetId).filter((id) => credentialIsConfigured(config, id));
  // By host only: a custom key's name is bot-proposed text and must never reach other bots' prompts.
  const hosts = Object.keys(config.customKeys ?? {}).sort().map(customCredentialId).filter((id) => credentialIsConfigured(config, id));
  const saved = [...targets.map((id) => `${CREDENTIAL_TARGETS[id].label} (${id})`), ...hosts];
  return saved.length ? ` Saved keys: ${saved.join(", ")}. Use them without asking, with call_api on their own host; Box is for Cloud VM. Request missing keys with request_credential, never in chat.` : "";
}

/** A key box still waiting on the person: not saved, not dismissed, not asked again below. */
export function isOpenSecret(secret: { provided?: unknown; dismissed?: unknown; retired?: unknown }): boolean {
  return secret.provided !== true && secret.dismissed !== true && secret.retired !== true;
}

export function isOpenCredentialRequest(
  message: {
    kind?: unknown;
    secret?: { target?: unknown; provided?: unknown; dismissed?: unknown; retired?: unknown };
    from?: { botId?: unknown };
  },
  target: CredentialId,
  requestingBotId: string,
  roomThread: boolean,
): boolean {
  return (
    message.kind === "secret" &&
    message.secret?.target === target &&
    isOpenSecret(message.secret) &&
    (!roomThread || message.from?.botId === requestingBotId)
  );
}

export function credentialResumeOutcome(state: {
  provided?: unknown;
  dismissed?: unknown;
}): "provided" | "dismissed" | null {
  const provided = state.provided === true;
  const dismissed = state.dismissed === true;
  if (provided === dismissed) return null;
  return provided ? "provided" : "dismissed";
}
