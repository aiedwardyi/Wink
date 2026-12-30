// Relay configuration file and operator key loading.

import { createPrivateKey, type KeyObject } from "node:crypto";
import { open } from "node:fs/promises";
import { posix } from "node:path";
import { z } from "zod";
import { parseServiceAccount, type GtsOptions } from "./eab.ts";
import type { RelayLimits } from "./limits.ts";

export const BASE_RE = /^(?=.{4,200}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const CLIENT_ID_RE = /^[A-Za-z0-9._-]{8,200}$/;
/** Origin only: no path. http is limited to loopback, for a dev sign-in page. */
const ORIGIN_RE = /^https:\/\/[a-z0-9.-]+(?::[0-9]{1,5})?$|^http:\/\/(?:localhost|127\.0\.0\.1)(?::[0-9]{1,5})?$/;

// SAFETY: every value is a non-negative number, like every RelayLimits field; keys that are not limits are never read.
const limitsSchema = z
  .record(z.string(), z.number().nonnegative())
  .optional()
  .transform((v) => v as Partial<RelayLimits> | undefined);

export const configSchema = z.strictObject({
  /** Base domain; PCs live at <label>.<base>, the relay at relay.<base>. */
  base: z.string().toLowerCase().regex(BASE_RE),
  /** Earlier bases still served, so PCs and phones set up on them keep working. */
  oldBases: z.array(z.string().toLowerCase().regex(BASE_RE)).max(4).optional(),
  listen: z
    .strictObject({ host: z.string().default("::"), port: z.int().min(1).max(65535).default(443) })
    .default({ host: "::", port: 443 }),
  dataDir: z.string().min(1).default("/var/lib/wink-relay"),
  /** Used only when systemd's CREDENTIALS_DIRECTORY is not set. */
  operatorKeyFile: z.string().optional(),
  revokedLabelsFile: z.string().optional(),
  acme: z.strictObject({
    directoryUrl: z.url({ protocol: /^https$/ }),
    email: z.email().optional(),
    termsOfServiceAgreed: z.literal(true),
  }),
  /** Absent: /v1/account and /v1/pcs answer 404. The two client ids must differ. */
  google: z
    .strictObject({
      desktopClientId: z.string().regex(CLIENT_ID_RE),
      webClientId: z.string().regex(CLIENT_ID_RE),
      signinOrigin: z.string().regex(ORIGIN_RE),
    })
    .refine((google) => google.desktopClientId !== google.webClientId)
    .optional(),
  /** Origin of the site with the page for short guest links. Absent or null: no PC is offered them and /v1/links answers 404. */
  guestSite: z.string().regex(ORIGIN_RE).nullish(),
  /** Needs `google`. Absent: no session recording and /v1/team answers 404. */
  teamOwnerEmail: z.email().max(320).optional(),
  /** Absent: /v1/stats answers 404. readKeySha256 is the hex SHA-256 of the key for GET /v1/stats/day/<date>. */
  stats: z
    .strictObject({
      keepDays: z.int().min(1).max(3650).default(90),
      maxDayBytes: z.int().min(1).default(200 * 1024 * 1024),
      readKeySha256: z.string().regex(/^[a-f0-9]{64}$/),
    })
    .optional(),
  /** Absent: /v1/acme/eab answers 404 and no service account key is read. GTS allows 100 new orders an hour per project. */
  gts: z
    .strictObject({
      project: z.string().regex(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/),
      /** Used only when systemd's CREDENTIALS_DIRECTORY is not set. */
      keyFile: z.string().optional(),
      perHour: z.int().min(1).max(100).default(60),
      perLabelPerDay: z.int().min(1).max(10).default(2),
    })
    .optional(),
  limits: limitsSchema,
});

export type RelayConfig = z.infer<typeof configSchema>;

const MAX_CONFIG_BYTES = 64 * 1024;
const MAX_KEY_BYTES = 4 * 1024;

async function readSmall(path: string, max: number, what: string, privateFile: boolean): Promise<string> {
  const handle = await open(path, "r");
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error(`${what} is not a regular file`);
    if (info.size > max) throw new Error(`${what} is too large`);
    if (privateFile && process.platform !== "win32" && (info.mode & 0o077) !== 0) {
      throw new Error(`${what} must not be readable by group or others (chmod 600)`);
    }
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}

export async function loadConfig(path: string): Promise<RelayConfig> {
  const text = await readSmall(path, MAX_CONFIG_BYTES, "config", false);
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error("config is not valid JSON");
  }
  const parsed = configSchema.safeParse(json);
  if (!parsed.success) {
    throw new Error(`config is invalid: ${parsed.error.issues.map((i) => i.path.join(".") || "(root)").join(", ")}`);
  }
  return parsed.data;
}

/** Reads an Ed25519 PKCS#8 PEM private key from a private file. Errors never echo key material. */
export async function readOperatorKey(path: string): Promise<KeyObject> {
  const pem = await readSmall(path, MAX_KEY_BYTES, "operator key file", true);
  let key: KeyObject;
  try {
    key = createPrivateKey({ key: pem, format: "pem" });
  } catch {
    throw new Error("operator key file is not a PEM private key");
  }
  if (key.asymmetricKeyType !== "ed25519") throw new Error("operator key must be Ed25519");
  return key;
}

/** systemd LoadCredential= wins over the config path. */
export function operatorKeyPath(config: RelayConfig, env: NodeJS.ProcessEnv = process.env): string {
  // A systemd credential path, so always POSIX separators.
  if (env.CREDENTIALS_DIRECTORY) return posix.join(env.CREDENTIALS_DIRECTORY, "operator.key");
  if (config.operatorKeyFile) return config.operatorKeyFile;
  throw new Error("no operator key: set CREDENTIALS_DIRECTORY or operatorKeyFile");
}

const MAX_GTS_KEY_BYTES = 16 * 1024;

/** The `gts` block with its service account key, or undefined (and no file read) without one. */
export async function loadGts(config: RelayConfig, env: NodeJS.ProcessEnv = process.env): Promise<GtsOptions | undefined> {
  if (!config.gts) return undefined;
  const { keyFile, ...gts } = config.gts;
  const path = env.CREDENTIALS_DIRECTORY ? posix.join(env.CREDENTIALS_DIRECTORY, "gts.json") : keyFile;
  if (!path) throw new Error("no gts key: set CREDENTIALS_DIRECTORY or gts.keyFile");
  let text: string;
  try {
    text = await readSmall(path, MAX_GTS_KEY_BYTES, "gts key file", true);
  } catch (error) {
    throw new Error(`gts key file unreadable: ${error instanceof Error && "code" in error ? String(error.code) : "error"}`);
  }
  return { ...gts, account: parseServiceAccount(text) };
}
