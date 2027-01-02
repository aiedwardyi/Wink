// Config + data dirs. One file, ~/.orbit/config.json, env fallbacks:
//   { "xai": {"key":"xai-…"}, "composio": {"apiKey":"ak_…"}, "box": {"token":"…"},
//     "instances": { "<instanceId>": {"driver":"grokAgent", …} } }
import { readFileSync, mkdirSync } from "node:fs";
import type { IncomingHttpHeaders } from "node:http";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";

import { botAvatarUrlSchema } from "../shared/bot-avatar.ts";
import { CALL_ANSWERS, LIVE_VOICES, type CallAnswer, type LiveVoice } from "../shared/live-call.ts";
import {
  CREDENTIAL_BROKER,
  credentialValue,
  isCustomHost,
  isCustomKey,
  type BrokeredCredentialId,
  type CustomKey,
} from "../shared/credential-request.ts";
import { keepDamaged, setAsideFile, writeFileAtomic } from "./atomic.ts";
import type { InstanceConfigMap } from "./contracts.ts";
import { resolveDataDir } from "./data-dir.ts";
import { geminiKeyInstance } from "./gemini-key-mode.ts";
import type { PhoneRelayConfig } from "./phone-relay/index.ts";
import { hostMatchesRemote } from "./remote-access.ts";
import { parseJson, schemaIssue, type JsonObject, type JsonValue } from "./schema.ts";
import { usageOrderConfigSchema, type UsageOrderConfig } from "./usage-order.ts";

const optionalText = z.string().optional();
const SSH_ALIAS = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

export const DEFAULT_ROOM_TURN_TIMEOUT_MINUTES = 1_440;
export const MIN_ROOM_TURN_TIMEOUT_MINUTES = 1;
export const MAX_ROOM_TURN_TIMEOUT_MINUTES = 1_440;
export const DEFAULT_LOCAL_VM_MODE = "shared" as const;
export const DEFAULT_LOCAL_VM_MAX_INSTANCES = 2;
export const MIN_LOCAL_VM_MAX_INSTANCES = 1;

export function isValidSshAlias(value: unknown): value is string {
  return typeof value === "string" && SSH_ALIAS.test(value);
}

/** Keep the persisted VPS shape deliberately smaller than an SSH connection. */
export function normalizeVpsConfig(raw: unknown): { sshAlias?: string } {
  if (raw === undefined || raw === null) return {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("vps must be an object containing an SSH config alias");
  }
  const alias = (raw as Record<string, unknown>).sshAlias;
  if (alias === undefined || alias === "") return {};
  if (!isValidSshAlias(alias)) {
    throw new Error("vps.sshAlias must be a simple SSH config alias (letters, numbers, dot, dash, or underscore)");
  }
  return { sshAlias: alias };
}

const vpsConfigSchema = z.object({
  sshAlias: z.string().refine((value) => value === "" || isValidSshAlias(value), {
    message: "must be a simple SSH config alias",
  }).optional(),
});
const roomConfigSchema = z.object({
  turnTimeoutMinutes: z
    .number()
    .int()
    .min(MIN_ROOM_TURN_TIMEOUT_MINUTES)
    .max(MAX_ROOM_TURN_TIMEOUT_MINUTES),
});
const localVmConfigSchema = z.object({
  mode: z.enum(["shared", "per-bot"]).optional(),
  maxInstances: z
    .number()
    .int()
    .min(MIN_LOCAL_VM_MAX_INSTANCES)
    .optional(),
});
const featureConfigSchema = z.object({
  /** Show each tool run in the transcript. Off unless explicitly enabled. */
  showToolCalls: z.boolean().optional(),
  toolDetailCapture: z.boolean().optional(),
  liveVerifyAuto: z.boolean().optional(),
  detailedReplies: z.boolean().optional(),
  /** Background notes from chat into MEMORY.md. On unless switched off. */
  memoryNotes: z.boolean().optional(),
  /** Experimental dial view of the model picker. Off unless explicitly enabled. */
  modelDial: z.boolean().optional(),
  /** Solved Forum fixes recalled quietly into bot context. On unless switched off. */
  forumRecall: z.boolean().optional(),
});
const instanceConfigSchema = z.object({
  driver: z.string().min(1),
  displayName: optionalText,
  accentColor: optionalText,
  environment: z.record(z.string(), z.string()).optional(),
  enabled: z.boolean().optional(),
  config: z.json().optional(),
});
const instanceConfigMapSchema = z.record(z.string(), instanceConfigSchema);
/** Private relay settings; never echoed by config or status APIs. */
const phoneRelayConfigSchema = z.object({
  base: z.string().optional(),
  enabled: z.boolean().optional(),
  acmeDirectories: z.array(z.string()).optional(),
  acmeAccounts: z
    .record(
      z.string(),
      z.object({
        eab: z.object({ kid: z.string(), hmacKey: z.string() }).optional(),
        contact: z.array(z.string()).optional(),
      }),
    )
    .optional(),
});
// Picks from the earlier list keep their side.
const OLD_VOICES: Record<string, LiveVoice> = { Kore: "Aoede", Charon: "Alnilam", Achird: "Alnilam" };
const appConfigSchema = z.object({
  xai: z.object({ key: optionalText, url: optionalText }).optional(),
  gemini: z.object({ apiKey: optionalText, chatAuth: z.enum(["login", "key"]).optional() }).optional(),
  // A voice dropped from the list later falls back to the default, not a config that fails to load.
  liveCall: z.object({ voice: z.preprocess((voice) => OLD_VOICES[voice as string] ?? voice, z.enum(LIVE_VOICES)).optional().catch(undefined), answer: z.enum(CALL_ANSWERS).optional().catch(undefined) }).optional(),
  /** `model` seeds the default selection; `provider` pins an OpenRouter
   * upstream (e.g. "fireworks"). Both are non-secret and optional. */
  openaiCompat: z
    .object({ key: optionalText, url: optionalText, model: optionalText, provider: optionalText })
    .optional(),
  /** Project key used for Sessions, catalog and agent tools. userId/sessionId
   * are non-secret local identifiers used to reuse one Composio Session. */
  composio: z.object({ apiKey: optionalText, userId: optionalText, sessionId: optionalText }).optional(),
  box: z.object({ token: optionalText }).optional(),
  vps: vpsConfigSchema.optional(),
  /** Voice credentials and the selected voice id. `provider` picks the
   * engine: "elevenlabs" (default; needs a key) or "system" (the Mac's
   * built-in voices, no key). */
  tts: z.object({ key: optionalText, voice: optionalText, provider: z.enum(["elevenlabs", "system"]).optional() }).optional(),
  /** OpenAI key used only by the in-process avatar image generator. */
  imageGen: z.object({ key: optionalText }).optional(),
  /** Keys only call_api uses; never handed to an engine. */
  anthropic: z.object({ key: optionalText }).optional(),
  vertex: z.object({ key: optionalText }).optional(),
  /** Non-secret profile details shown in the sidebar. The cleared markers stop Google sign-in refilling what the user removed; googleAvatarUrl is the photo that came from Google. */
  profile: z
    .object({
      name: optionalText, email: optionalText, avatarUrl: botAvatarUrlSchema.optional(), nameCleared: z.boolean().optional(),
      avatarCleared: z.boolean().optional(), googleAvatarUrl: botAvatarUrlSchema.optional(),
      avatarSync: z.object({ recordedAt: z.number().int().positive(), workspaceId: z.string().optional(), stamp: z.string().optional() }).optional(),
    })
    .optional(),
  rooms: roomConfigSchema.optional(),
  localVm: localVmConfigSchema.optional(),
  features: featureConfigSchema.optional(),
  instances: instanceConfigMapSchema.optional(),
  // A bad section turns the feature off instead of discarding the whole file.
  phoneRelay: phoneRelayConfigSchema.optional().catch(undefined),
  usageOrder: usageOrderConfigSchema.optional().catch(undefined),
});
/** Custom keys by host, validated against their binding. Env and patches only, never config.json. */
const customKeysSchema = z
  .record(z.string(), z.object({ name: z.string(), header: z.string(), prefix: z.string(), key: z.string() }).nullable())
  .refine(
    (keys) => Object.entries(keys).every(([host, saved]) => (saved ? isCustomKey(host, saved) : isCustomHost(host))),
    "Invalid custom key",
  );
/** call_api sends these as header values; a control character would make Headers throw with the key in its message. */
const headerSafe = (key = "") => !/[\x00-\x1f\x7f]/.test(key.trim());
/** An empty avatarUrl removes the photo; an undefined value drops its key when saveConfig writes the file. */
const profilePatchSchema = z
  .object({ name: optionalText, email: optionalText, avatarUrl: z.union([botAvatarUrlSchema, z.literal("")]).optional() })
  .transform(({ avatarUrl, ...profile }) => ({
    ...profile,
    ...(profile.name === undefined ? {} : { nameCleared: profile.name.trim() ? undefined : true }),
    ...(avatarUrl === undefined ? {} : { avatarUrl: avatarUrl || undefined, avatarCleared: avatarUrl ? undefined : true }),
  }));
const appConfigPatchSchema = appConfigSchema
  .omit({ instances: true, phoneRelay: true, usageOrder: true })
  .extend({ profile: profilePatchSchema.optional(), customKeys: customKeysSchema.optional() })
  .refine(
    (patch) =>
      (Object.keys(CREDENTIAL_BROKER) as BrokeredCredentialId[]).every((id) => headerSafe(credentialValue(patch, id))) &&
      Object.values(patch.customKeys ?? {}).every((saved) => headerSafe(saved?.key)),
    "Keys cannot contain line breaks or control characters",
  );
const jsonObjectSchema = z.record(z.string(), z.json());

export interface AppConfig {
  xai?: { key?: string; url?: string };
  gemini?: { apiKey?: string; chatAuth?: "login" | "key" };
  liveCall?: { voice?: LiveVoice; answer?: CallAnswer };
  openaiCompat?: { key?: string; url?: string; model?: string; provider?: string };
  composio?: { apiKey?: string; userId?: string; sessionId?: string };
  box?: { token?: string };
  /** A named host from the user's SSH config. Authentication stays with SSH. */
  vps?: { sshAlias?: string };
  tts?: { key?: string; voice?: string; provider?: "elevenlabs" | "system" };
  imageGen?: { key?: string };
  anthropic?: { key?: string };
  vertex?: { key?: string };
  customKeys?: Record<string, CustomKey | null>;
  profile?: z.infer<typeof appConfigSchema>["profile"];
  rooms?: { turnTimeoutMinutes: number };
  /** Shared preserves the historical singleton. Per-bot gives every bot a
   * separate container, durable workspace, viewer and lease. */
  localVm?: { mode?: "shared" | "per-bot"; maxInstances?: number };
  /** Product switches. Every flag defaults to off except memoryNotes, liveVerifyAuto and forumRecall. */
  features?: { showToolCalls?: boolean; toolDetailCapture?: boolean; liveVerifyAuto?: boolean; detailedReplies?: boolean; memoryNotes?: boolean; modelDial?: boolean; forumRecall?: boolean };
  instances?: InstanceConfigMap;
  phoneRelay?: PhoneRelayConfig;
  /** Usage order the user set by drag; only PUT /api/usage-order writes it. */
  usageOrder?: UsageOrderConfig;
}
export type ConfigPatch = z.output<typeof appConfigPatchSchema>;

export function parseStoredConfig(value: JsonValue): AppConfig {
  const parsed = appConfigSchema.safeParse(value);
  if (!parsed.success) throw new Error(schemaIssue(parsed.error, "Invalid stored configuration"));
  return parsed.data;
}

/** The stored settings without the values that do not read, so a bad one never hides the rest. */
function readableConfig(stored: JsonObject): JsonObject {
  const good = structuredClone(stored);
  // A part that cannot be without the value goes with it.
  for (let up = 0; up < 4; up++) {
    for (const { path } of appConfigSchema.safeParse(good).error?.issues ?? []) {
      const at = path.slice(0, Math.max(1, path.length - up));
      const key = at.pop()!;
      const holder = at.reduce<any>((part, name) => part?.[name], good);
      if (holder) delete holder[key];
    }
  }
  return good;
}

export function parseConfigPatch(value: JsonValue): ConfigPatch {
  const parsed = appConfigPatchSchema.safeParse(value);
  if (!parsed.success) {
    throw Object.assign(new Error(schemaIssue(parsed.error, "Invalid configuration")), { status: 400 });
  }
  return parsed.data;
}

/** Remote credential writes need confirmation from the encrypted desktop store. */
export function customKeyStorageError(
  patch: ConfigPatch,
  headers: IncomingHttpHeaders,
  remoteHost: string | undefined,
  externalSecretStorage: boolean,
  relay = false,
  remoteSession = false,
) {
  const phone = headers["x-openmausbot-companion"] === "1" || hostMatchesRemote(headers.host, remoteHost);
  const hasCredential = patch.xai?.key !== undefined || patch.gemini?.apiKey !== undefined ||
    patch.openaiCompat?.key !== undefined || patch.composio?.apiKey !== undefined ||
    patch.box?.token !== undefined || patch.tts?.key !== undefined || patch.imageGen?.key !== undefined ||
    patch.anthropic?.key !== undefined || patch.vertex?.key !== undefined || patch.customKeys !== undefined;
  if (hasCredential && !externalSecretStorage && (relay || phone || remoteSession)) {
    return patch.customKeys ? "Custom keys need the desktop app's encrypted key store" : "invalid-credential";
  }
  if (!patch.customKeys) return undefined;
  if (externalSecretStorage && !relay && !phone) return undefined;
  return "Custom keys need the desktop app's encrypted key store";
}

/** Drop the legacy OpenCode section from the stored file. The engine is gone
 * and no driver reads it, but upgrades keep a plaintext apiKey on disk: zod
 * strips unknown keys in memory only, so nothing ever rewrites the file.
 * Cleanup-only — the section is swept, never consumed. Returns "swept" when
 * the file was rewritten, "absent" when there was provably nothing to remove
 * (missing file, or valid JSON without the key), and "failed" whenever we
 * cannot tell — an unreadable or unparseable file may still hold the secret,
 * and a failed rewrite leaves it in place. Boot surfaces "failed" so the
 * plaintext never survives silently. Never throws. The rewrite keeps the
 * 0o600 secret-file mode saveConfig uses. */
export function sweepLegacyOpencodeKey(
  dataDir: string = DATA_DIR,
  // Injected so tests can fail the rewrite deterministically: POSIX mode
  // bits do not fail writes on Windows, so no filesystem trick fails the
  // rewrite on every OS.
  write: typeof writeFileAtomic = writeFileAtomic,
): "swept" | "absent" | "failed" {
  const path = join(dataDir, "config.json");
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "ENOENT" ? "absent" : "failed";
  }
  let raw: unknown;
  try {
    raw = parseJson(text);
  } catch {
    return "failed";
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || !Object.hasOwn(raw, "opencodeGo")) return "absent";
  const { opencodeGo: _dropped, ...rest } = raw as Record<string, unknown>;
  try {
    write(path, `${JSON.stringify(rest, null, 2)}\n`, { mode: 0o600 });
  } catch {
    return "failed";
  }
  return "swept";
}

export function vpsSshAlias(cfg: AppConfig): string | null {
  return isValidSshAlias(cfg.vps?.sshAlias) ? cfg.vps.sshAlias : null;
}

export function roomTurnTimeoutMinutes(cfg: AppConfig): number {
  return cfg.rooms?.turnTimeoutMinutes ?? DEFAULT_ROOM_TURN_TIMEOUT_MINUTES;
}

export function localVmMode(cfg: AppConfig): "shared" | "per-bot" {
  return cfg.localVm?.mode ?? DEFAULT_LOCAL_VM_MODE;
}

export function localVmMaxInstances(cfg: AppConfig): number {
  return cfg.localVm?.maxInstances ?? DEFAULT_LOCAL_VM_MAX_INSTANCES;
}

export function memoryNotesEnabled(cfg: AppConfig, bot?: { memoryNotes?: boolean } | null): boolean {
  return bot?.memoryNotes ?? (cfg.features?.memoryNotes !== false);
}

export function detailedRepliesEnabled(cfg: AppConfig): boolean {
  return cfg.features?.detailedReplies === true;
}

export function showToolCallsEnabled(cfg: AppConfig): boolean {
  return cfg.features?.showToolCalls === true;
}

export function forumRecallEnabled(cfg: AppConfig): boolean {
  return cfg.features?.forumRecall !== false;
}

// OMB_DATA_DIR isolates test/soak rigs from the user's real fleet.
export const DATA_DIR = resolveDataDir("server/config.ts");
export const DOWNLOADS_DIR = process.env.OMB_DOWNLOADS_DIR ?? join(homedir(), "Downloads");
export const EVENTS_DIR = join(DATA_DIR, "events");
export const NATIVE_DIR = join(DATA_DIR, "native");

export const BACKUP_MAX_BYTES = 2 * 1024 ** 3;
const backupFileSchema = z.object({ dir: z.string().trim().min(1).optional(), maxBytes: z.number().int().positive().optional() });

/** Backup place and cap, from a file of their own so sync and config patches never carry them. */
export function backupSettings(dataDir = DATA_DIR): { dir: string; maxBytes: number } {
  let saved: z.output<typeof backupFileSchema> = {};
  try {
    saved = backupFileSchema.parse(parseJson(readFileSync(join(dataDir, "backup.json"), "utf8")));
  } catch {
    /* no file: the defaults */
  }
  return { dir: resolve(saved.dir ?? join(homedir(), "Wink Backups")), maxBytes: saved.maxBytes ?? BACKUP_MAX_BYTES };
}

export function ensureDirs() {
  for (const dir of [DATA_DIR, EVENTS_DIR, NATIVE_DIR]) mkdirSync(dir, { recursive: true });
}

export function loadConfig(): AppConfig {
  let cfg: AppConfig = {};
  let stored: JsonObject = {};
  try {
    stored = jsonObjectSchema.parse(parseJson(readFileSync(join(DATA_DIR, "config.json"), "utf8")));
    cfg = parseStoredConfig(stored);
  } catch {
    /* first run — env fallbacks below */
    cfg = parseStoredConfig(readableConfig(stored));
  }
  // Env wins over the file for every credential. The desktop shell keeps
  // these secrets OS-encrypted and hands them to this process as env at
  // spawn, leaving config.json without the plaintext field — so the file
  // value is the dev-mode (no desktop shell) fallback, not the primary.
  // Anything that saves a credential mid-session must keep process.env in
  // step (syncCredentialEnv below), or the value injected at boot would
  // shadow the save until the next launch.
  cfg.xai = { ...cfg.xai };
  if (process.env.XAI_API_KEY !== undefined) cfg.xai.key = process.env.XAI_API_KEY;
  cfg.gemini = { ...cfg.gemini };
  if (process.env.GEMINI_API_KEY !== undefined) cfg.gemini.apiKey = process.env.GEMINI_API_KEY;
  cfg.openaiCompat = { ...cfg.openaiCompat };
  if (process.env.OPENAI_COMPAT_API_KEY !== undefined) cfg.openaiCompat.key = process.env.OPENAI_COMPAT_API_KEY;
  if (process.env.OPENAI_COMPAT_URL !== undefined) cfg.openaiCompat.url = process.env.OPENAI_COMPAT_URL;
  if (process.env.OPENAI_COMPAT_MODEL !== undefined) cfg.openaiCompat.model = process.env.OPENAI_COMPAT_MODEL;
  if (process.env.OPENAI_COMPAT_PROVIDER !== undefined) cfg.openaiCompat.provider = process.env.OPENAI_COMPAT_PROVIDER;
  cfg.composio = { ...cfg.composio };
  if (process.env.COMPOSIO_API_KEY !== undefined) cfg.composio.apiKey = process.env.COMPOSIO_API_KEY;
  cfg.box = { ...cfg.box };
  if (process.env.BOX_TOKEN !== undefined) cfg.box.token = process.env.BOX_TOKEN;
  cfg.tts = { ...cfg.tts };
  if (process.env.OMB_TTS_KEY !== undefined) cfg.tts.key = process.env.OMB_TTS_KEY;
  cfg.imageGen = { ...cfg.imageGen };
  if (process.env.OMB_OPENAI_IMAGE_KEY !== undefined) cfg.imageGen.key = process.env.OMB_OPENAI_IMAGE_KEY;
  cfg.anthropic = { ...cfg.anthropic };
  if (process.env.OMB_ANTHROPIC_KEY !== undefined) cfg.anthropic.key = process.env.OMB_ANTHROPIC_KEY;
  cfg.vertex = { ...cfg.vertex };
  if (process.env.OMB_VERTEX_KEY !== undefined) cfg.vertex.key = process.env.OMB_VERTEX_KEY;
  cfg.customKeys = customKeysFromEnv();
  return cfg;
}

function customKeysFromEnv(): Record<string, CustomKey | null> {
  try {
    return customKeysSchema.parse(JSON.parse(process.env.OMB_CUSTOM_KEYS ?? "{}"));
  } catch {
    return {};
  }
}

/** After saveConfig() writes a credential, the running process's env must
 * follow the newest value — loadConfig() prefers env, so the secret injected
 * at boot would otherwise shadow the save until relaunch: the UI would show
 * "saved" while every turn still used the old key. An empty string means the
 * user cleared the credential, so the var is dropped and the (now empty)
 * file value is authoritative again. Fields absent from the patch are
 * untouched. */
export function syncCredentialEnv(patch: Partial<AppConfig>): void {
  const secrets: Array<[value: string | undefined, name: string]> = [
    [patch.xai?.key, "XAI_API_KEY"],
    [patch.gemini?.apiKey, "GEMINI_API_KEY"],
    [patch.openaiCompat?.key, "OPENAI_COMPAT_API_KEY"],
    [patch.composio?.apiKey, "COMPOSIO_API_KEY"],
    [patch.box?.token, "BOX_TOKEN"],
    [patch.tts?.key, "OMB_TTS_KEY"],
    [patch.imageGen?.key, "OMB_OPENAI_IMAGE_KEY"],
    [patch.anthropic?.key, "OMB_ANTHROPIC_KEY"],
    [patch.vertex?.key, "OMB_VERTEX_KEY"],
  ];
  for (const [value, name] of secrets) {
    if (value === undefined) continue;
    if (value) process.env[name] = value;
    else delete process.env[name];
  }
  if (patch.customKeys) {
    const keys = { ...customKeysFromEnv(), ...patch.customKeys };
    for (const host of Object.keys(keys)) if (!keys[host]) delete keys[host];
    if (Object.keys(keys).length) process.env.OMB_CUSTOM_KEYS = JSON.stringify(keys);
    else delete process.env.OMB_CUSTOM_KEYS;
  }
  // loadConfig() also prefers env for url/model/provider, so a saved value
  // must follow the same set-when-truthy / delete-when-cleared rule as keys.
  const settings: Array<[value: string | undefined, name: string]> = [
    [patch.openaiCompat?.url, "OPENAI_COMPAT_URL"],
    [patch.openaiCompat?.model, "OPENAI_COMPAT_MODEL"],
    [patch.openaiCompat?.provider, "OPENAI_COMPAT_PROVIDER"],
  ];
  for (const [value, name] of settings) {
    if (value === undefined) continue;
    if (value) process.env[name] = value;
    else delete process.env[name];
  }
}

/** Env names of every workspace credential this process may be holding —
 * injected at boot by the desktop shell or exported by a developer. Spawned
 * engine CLIs must never inherit them: the one driver that consumes a given
 * secret receives it through instanceConfigs() narrowing, and to every other
 * child these are someone else's keys riding along in `...process.env`. */
export const WORKSPACE_CREDENTIAL_ENV = [
  "XAI_API_KEY",
  "GEMINI_API_KEY",
  "OPENAI_COMPAT_API_KEY",
  "OPENAI_COMPAT_URL",
  "BOX_TOKEN",
  "OMB_TTS_KEY",
  "OMB_OPENAI_IMAGE_KEY",
  "OMB_ANTHROPIC_KEY",
  "OMB_VERTEX_KEY",
  "OMB_CUSTOM_KEYS",
  "COMPOSIO_API_KEY",
  "OMB_COMPOSIO_BROKER_TOKEN",
] as const;

/** Env names a provider CLI might read as its own billing identity. A spawned
 * engine keeps only what its driver explicitly allows: a foreign key riding
 * along in `...process.env` must not flip a subscription CLI onto
 * pay-as-you-go billing the user never granted. */
export const PROVIDER_CREDENTIAL_ENV = [
  "ANTHROPIC_API_KEY",
  "FACTORY_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "KIMI_API_KEY",
  "MOONSHOT_API_KEY",
  "MINIMAX_API_KEY",
  "OPENAI_API_KEY",
  "META_API_KEY",
  "XAI_API_KEY",
  "CURSOR_API_KEY",
  "CURSOR_AUTH_TOKEN",
] as const;

/** What a credential is *named* like, whatever provider ships it next. The two
 * lists above can only name keys someone remembered to add; this catches the
 * one they didn't, which is the whole point of an allowlist. Matching the
 * trailing noun rather than a full name is what makes it general: KEY covers
 * API_KEY and AWS's SECRET_ACCESS_KEY alike, KEY_ID covers ACCESS_KEY_ID, and
 * TOKEN covers every AUTH_/ACCESS_/SESSION_ spelling. */
const CREDENTIAL_ENV_NAME = /(^|_)(KEY|KEY_ID|SECRET|TOKEN|PASSWORD|CREDENTIALS)$/i;

/** Drop every credential from a child env (in place) except the names
 * `allowed` grants. Allowlist, not denylist: a provider key nobody has added
 * to the lists above is excluded because it was never granted, rather than
 * inherited because it was never listed. */
export function applyCredentialAllowlist(
  env: Record<string, string | undefined>,
  allowed: Iterable<string> = [],
): void {
  const keep = new Set([...allowed].map((key) => key.toUpperCase()));
  const named = new Set<string>([...PROVIDER_CREDENTIAL_ENV, ...WORKSPACE_CREDENTIAL_ENV]);
  for (const key of Object.keys(env)) {
    if (!keep.has(key.toUpperCase()) && (named.has(key.toUpperCase()) || CREDENTIAL_ENV_NAME.test(key))) delete env[key];
  }
}

/** A copy of `env` for a helper CLI, without saved keys or Wink's own tokens. */
export function scrubbedEnv(env: Record<string, string | undefined>, allowed: Iterable<string> = []): NodeJS.ProcessEnv {
  const copy = { ...env };
  applyCredentialAllowlist(copy, allowed);
  return copy;
}

/** Merge a partial config into ~/.orbit/config.json (secrets never
 * echoed back — callers report configured-or-not booleans only). */
export function saveConfig(patch: Partial<AppConfig>): void {
  const p = join(DATA_DIR, "config.json");
  let disk: JsonObject = {};
  let damaged = false;
  try {
    const parsed = jsonObjectSchema.safeParse(parseJson(readFileSync(p, "utf8")));
    if (parsed.success) disk = parsed.data;
    else damaged = true;
  } catch (error) {
    // a missing file is the first write
    damaged = !(error instanceof Error && "code" in error && error.code === "ENOENT");
  }
  const checkedPatch = appConfigSchema.partial().parse(patch);
  if (!appConfigSchema.safeParse(disk).success) {
    keepDamaged(p);
    disk = readableConfig(disk);
  }
  for (const key of ["xai", "gemini", "liveCall", "openaiCompat", "composio", "box", "tts", "imageGen", "anthropic", "vertex", "profile", "rooms", "localVm", "features", "phoneRelay"] as const) {
    const section = checkedPatch[key];
    if (!section) continue;
    const current = jsonObjectSchema.safeParse(disk[key]);
    const merged: JsonObject = current.success ? { ...current.data } : {};
    Object.assign(merged, section);
    disk[key] = merged;
  }
  if (checkedPatch.vps !== undefined) disk.vps = normalizeVpsConfig(checkedPatch.vps);
  if (checkedPatch.usageOrder !== undefined) disk.usageOrder = checkedPatch.usageOrder;
  if (checkedPatch.instances) {
    const currentInstances = jsonObjectSchema.safeParse(disk.instances);
    const diskInstances: JsonObject = currentInstances.success ? currentInstances.data : {};
    for (const [instanceId, entry] of Object.entries(checkedPatch.instances)) {
      const current = jsonObjectSchema.safeParse(diskInstances[instanceId]);
      const merged: JsonObject = current.success ? { ...current.data } : {};
      Object.assign(merged, entry);
      diskInstances[instanceId] = merged;
    }
    disk.instances = diskInstances;
  }
  mkdirSync(DATA_DIR, { recursive: true });
  if (damaged) setAsideFile(p);
  writeFileAtomic(p, JSON.stringify(disk, null, 2), { mode: 0o600 });
}

/** Inject credentials only into the driver that consumes them. */
function injectedEnvironment(cfg: AppConfig, driver: string): Map<string, string> {
  const environment = new Map<string, string>();
  if (driver === "boxAgent" && cfg.box?.token) environment.set("BOX_TOKEN", cfg.box.token);
  return environment;
}

// Default fleet: one instance per built-in driver (upstream
// defaultInstanceIdForDriver — instanceId defaults to the driver kind).
// Config-file keys are injected as per-instance environment so drivers
// see them without needing real process env vars — but only into the
// driver that consumes each key (injectedEnvironment above).
export function instanceConfigs(cfg: AppConfig, accounts?: readonly import("./account-policy.ts").AccountContext[]): InstanceConfigMap {
  // The default `grok` instance rides the `grokAgent` driver: like claude and
  // codex it needs no credential from us, just the CLI installed and logged
  // in (it shows up unavailable otherwise).
  //
  // Order reflects real usage, not alphabetical or install order: every
  // user's main engine is claude, so a new bot with nothing else deciding
  // gets claude first. Codex and grok are each somebody's second choice;
  // codex ranks above grok only because grok bills from a balance that
  // never refills, so it's the one engine that can sit at 100% used.
  const DEFAULT_FLEET: InstanceConfigMap = {
    claude: { driver: "claudeAgent" },
    codex: { driver: "codex" },
    grok: { driver: "grokAgent" },
    antigravity: { driver: "antigravityAgent" },
    muse: { driver: "museAgent" },
    computer: { driver: "boxAgent" },
    glimmer: { driver: "glimmerAgent" },
  };
  // New default-fleet engines that existing product configs would otherwise
  // never see.
  const PRODUCT_FLEET_ADDITIONS = {
    muse: { driver: "museAgent" },
    glimmer: { driver: "glimmerAgent" },
  } as const;
  const configured = cfg.instances && Object.keys(cfg.instances).length ? cfg.instances : null;
  const map: InstanceConfigMap = configured ? { ...configured } : { ...DEFAULT_FLEET };
  // Product fleets pick up newly shipped engines. A one-off test/shadow map
  // (no claude/grok/codex) is left exactly as written.
  if (
    configured &&
    (Object.hasOwn(configured, "claude") || Object.hasOwn(configured, "grok") || Object.hasOwn(configured, "codex"))
  ) {
    for (const [id, entry] of Object.entries(PRODUCT_FLEET_ADDITIONS)) {
      if (!Object.hasOwn(map, id)) map[id] = { ...entry };
    }
  }
  for (const [id, sourceEntry] of Object.entries(map)) {
    // instanceConfigs() builds a transient runtime map: never mutate the
    // caller's persisted entries.
    const entry = { ...sourceEntry };
    map[id] = entry;
    const environment = { ...entry.environment };
    for (const [key, value] of injectedEnvironment(cfg, entry.driver)) environment[key] = value;
    entry.environment = environment;
  }
  if (accounts?.length) for (const account of accounts) {
    if (!Object.hasOwn(map, account.of) || Object.hasOwn(map, account.id)) throw new Error("Invalid account instance");
    const base = map[account.of];
    map[account.id] = { ...base, environment: { ...base.environment }, account };
  }
  for (const entry of Object.values(map)) {
    // The saved Gemini API key belongs to the default row only, never added Google rows.
    if (entry.driver === "antigravityAgent" && !entry.account) Object.assign(entry, geminiKeyInstance(cfg, entry));
  }
  return map;
}
