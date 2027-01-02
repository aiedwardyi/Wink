import { sign, verify, type KeyObject } from "node:crypto";
import { z } from "zod";
import { publicKeyFromRaw, rawPublicKey } from "./relay-protocol.ts";

export const BOX_PATH = "/v1/room-box";
export const BOX_BYTES = 4 * 1024 * 1024;

const key = z.string().regex(/^[A-Za-z0-9_-]{43}$/).refine((s) => Buffer.from(s, "base64url").toString("base64url") === s);
const data = z.string().regex(/^[A-Za-z0-9_-]+$/);
const version = z.int().positive();
const device = z.strictObject({
  pk: key,
  seat: key,
  owner: z.boolean(),
  seal: z.string().regex(/^v1\.[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{24,700}$/),
});
const roster = z.strictObject({ kind: z.literal("roster"), version, devices: z.array(device), data, admin: data });
const post = z.strictObject({ kind: z.literal("post"), version, id: key, data, claim: key.optional() });
const claim = z.strictObject({ kind: z.literal("claim"), version, id: key, claim: key });
const actionSchema = z.discriminatedUnion("kind", [
  roster,
  post,
  claim,
  z.strictObject({ kind: z.literal("read") }),
  z.strictObject({ kind: z.literal("watch") }),
  z.strictObject({ kind: z.literal("ack"), through: z.int().nonnegative() }),
]);
const requestSchema = z.strictObject({ box: key, pk: key, action: actionSchema, sig: z.string().regex(/^[A-Za-z0-9_-]{86}$/) });

export type BoxRoster = z.infer<typeof roster>;
export type BoxPost = z.infer<typeof post>;
export type BoxAction = z.infer<typeof actionSchema>;
export type BoxRequest<T extends BoxAction = BoxAction> = { box: string; pk: string; action: T; sig: string };
type BoxItem = { seq: number; at: number; request: BoxRequest<BoxPost> };
export type BoxView = {
  rosters: BoxRequest<BoxRoster>[];
  lines: BoxItem[];
  claims: BoxRequest<z.infer<typeof claim>>[];
  head: number;
  online: boolean;
};

function payload(box: string, pk: string, action: BoxAction): Buffer {
  return Buffer.from("wink-room-box-v1\n" + box + "\n" + pk + "\n" + JSON.stringify(action));
}

export function signBox<T extends BoxAction>(key: KeyObject, box: string, action: T): BoxRequest<T> {
  const pk = rawPublicKey(key).toString("base64url");
  const sig = sign(null, payload(box, pk, action), key).toString("base64url");
  return { box, pk, action, sig };
}

export function verifyBox(request: BoxRequest): boolean {
  if (!requestSchema.safeParse(request).success) return false;
  const { box, pk, action, sig } = request;
  const publicKey = publicKeyFromRaw(pk);
  const bytes = Buffer.from(sig, "base64url");
  // Parsing into the schema's key order would change the signed JSON.
  return !!publicKey && bytes.toString("base64url") === sig && verify(null, payload(box, pk, action), publicKey, bytes);
}

export function validRoster(home: string, next: BoxRequest<BoxRoster>, previous?: BoxRoster): boolean {
  const { devices, version } = next.action;
  if (version !== (previous?.version ?? 0) + 1) return false;
  if (new Set(devices.map((d) => d.pk)).size !== devices.length || new Set(devices.map((d) => d.seat)).size !== devices.length) return false;
  const owners = new Map(devices.filter((d) => d.owner).map((d) => [d.pk, d.seat]));
  if (!owners.has(home)) return false;
  if (next.pk === home) return true;
  const prior = previous?.devices.filter((d) => d.owner);
  return !!prior && owners.has(next.pk) && prior.length === owners.size && prior.every((d) => owners.get(d.pk) === d.seat);
}
