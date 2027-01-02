// Narrow, versioned peer-feed frame schema for live chat sync.
// Carries only session handshakes, per-writer progress summaries, masked
// assistant preview deltas, original committed chat-sync packets, preview
// clears, card claims and decisions, questions for missed packets and heartbeats.
import { z } from "zod";

import { parseJson } from "../schema.ts";
import type { RawSyncPacket } from "../thread-sync-v2-engine.ts";

export const LIVE_SYNC_PROTOCOL_VERSION = 1 as const;
export const LIVE_SYNC_SCOPE = "live-sync" as const;
export const LIVE_SYNC_MAX_PACKETS_PER_FRAME = 128;
export const LIVE_SYNC_REPLAY_LIMIT = 1_000;
export const LIVE_SYNC_MAX_DELTA_CHARS = 64 * 1024;
export const LIVE_SYNC_MAX_FRAME_BYTES = 1024 * 1024;
export const LIVE_SYNC_MAX_THREADS_PER_PROGRESS = 10_000;

export const liveSyncIdSchema = z.string().min(1).max(96).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
export const liveSyncThreadIdSchema = z.string().min(1).max(96).regex(/^[A-Za-z0-9_-]+$/);
const keyIdSchema = z.string().min(1).max(200);
const nonNegInt = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const posInt = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/);
const base64Schema = z.string().min(1).regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/);
const cursorSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}:(?:0|[1-9]\d{0,15})$/);

const threadProgressSchema = z.object({
  botSyncId: liveSyncIdSchema,
  threadId: liveSyncThreadIdSchema,
  seen: z.record(liveSyncIdSchema, nonNegInt),
}).strict();

const packetSchema = z.object({
  seq: posInt,
  hash: sha256Schema,
  bytes: base64Schema,
}).strict();

const helloFrameSchema = z.object({
  v: z.literal(LIVE_SYNC_PROTOCOL_VERSION),
  kind: z.literal("hello"),
  streamId: liveSyncIdSchema,
  cursor: cursorSchema,
  resumed: z.boolean(),
  source: liveSyncIdSchema,
  writerId: liveSyncIdSchema,
  workspaceId: liveSyncIdSchema,
  now: nonNegInt,
  progress: z.array(threadProgressSchema).max(LIVE_SYNC_MAX_THREADS_PER_PROGRESS).optional(),
}).strict();

const progressFrameSchema = z.object({
  v: z.literal(LIVE_SYNC_PROTOCOL_VERSION),
  kind: z.literal("progress"),
  source: liveSyncIdSchema,
  writerId: liveSyncIdSchema,
  threads: z.array(threadProgressSchema).max(LIVE_SYNC_MAX_THREADS_PER_PROGRESS),
}).strict();

const deltaFrameSchema = z.object({
  v: z.literal(LIVE_SYNC_PROTOCOL_VERSION),
  kind: z.literal("delta"),
  source: liveSyncIdSchema,
  threadId: liveSyncThreadIdSchema,
  turnId: keyIdSchema,
  itemId: keyIdSchema,
  offset: nonNegInt,
  text: z.string().min(1).max(LIVE_SYNC_MAX_DELTA_CHARS),
  replace: z.boolean().optional(),
}).strict();

const packetsFrameSchema = z.object({
  v: z.literal(LIVE_SYNC_PROTOCOL_VERSION),
  kind: z.literal("packets"),
  source: liveSyncIdSchema,
  botSyncId: liveSyncIdSchema,
  threadId: liveSyncThreadIdSchema,
  writerId: liveSyncIdSchema,
  firstSeq: posInt,
  lastSeq: posInt,
  packets: z.array(packetSchema).min(1).max(LIVE_SYNC_MAX_PACKETS_PER_FRAME),
}).strict();

const previewClearReasonSchema = z.enum(["completed", "aborted", "branch", "replaced", "disconnected"]);

const previewClearFrameSchema = z.object({
  v: z.literal(LIVE_SYNC_PROTOCOL_VERSION),
  kind: z.literal("preview.clear"),
  source: liveSyncIdSchema,
  threadId: liveSyncThreadIdSchema,
  turnId: keyIdSchema.optional(),
  itemId: keyIdSchema.optional(),
  reason: previewClearReasonSchema,
}).strict();

const cardClaimSchema = z.object({
  v: z.literal(LIVE_SYNC_PROTOCOL_VERSION),
  kind: z.literal("card.claim"),
  source: liveSyncIdSchema,
  threadId: liveSyncThreadIdSchema,
  cardId: keyIdSchema,
  seq: posInt,
}).strict();

const cardReplySchema = cardClaimSchema.extend({
  kind: z.literal("card.reply"),
  pending: z.literal(true).optional(),
  choice: z.union([nonNegInt, z.literal("dismissed"), z.literal("answered")]).optional(),
});

const cardDecisionSchema = cardClaimSchema.omit({ seq: true }).extend({
  kind: z.literal("card.decision"),
  behavior: z.enum(["allow", "deny"]),
});

const missingNoneSchema = z.object({
  v: z.literal(LIVE_SYNC_PROTOCOL_VERSION),
  kind: z.literal("missing.none"),
  source: liveSyncIdSchema,
  threadId: liveSyncThreadIdSchema,
  first: posInt,
}).strict();

const missingAskSchema = missingNoneSchema.extend({
  kind: z.literal("missing.ask"),
  last: posInt,
});

const heartbeatFrameSchema = z.object({
  v: z.literal(LIVE_SYNC_PROTOCOL_VERSION),
  kind: z.literal("heartbeat"),
  now: nonNegInt,
}).strict();

export const liveSyncFrameSchema = z.discriminatedUnion("kind", [
  helloFrameSchema,
  progressFrameSchema,
  deltaFrameSchema,
  packetsFrameSchema,
  previewClearFrameSchema,
  cardClaimSchema,
  cardReplySchema,
  cardDecisionSchema,
  missingAskSchema,
  missingNoneSchema,
  heartbeatFrameSchema,
]).superRefine((frame, ctx) => {
  if (frame.kind !== "packets") return;
  if (frame.lastSeq !== frame.firstSeq + frame.packets.length - 1) {
    ctx.addIssue({ code: "custom", path: ["lastSeq"], message: "Packet range end does not match packet count" });
    return;
  }
  for (const [index, packet] of frame.packets.entries()) {
    if (packet.seq !== frame.firstSeq + index) {
      ctx.addIssue({ code: "custom", path: ["packets", index, "seq"], message: "Packet sequence must be contiguous" });
      return;
    }
  }
});

export type LiveSyncPacket = RawSyncPacket;
export type LiveCardFrame = z.infer<typeof cardClaimSchema> | z.infer<typeof cardReplySchema>;
export type LiveCardDecision = z.infer<typeof cardDecisionSchema>;
export type LiveMissingAsk = z.infer<typeof missingAskSchema>;
export type LiveMissingFrame = LiveMissingAsk | z.infer<typeof missingNoneSchema>;
export type LiveSyncThreadProgress = z.infer<typeof threadProgressSchema>;
export type LiveSyncHelloFrame = z.infer<typeof helloFrameSchema>;
export type LiveSyncProgressFrame = z.infer<typeof progressFrameSchema>;
export type LiveSyncDeltaFrame = z.infer<typeof deltaFrameSchema>;
export type LiveSyncPacketsFrame = z.infer<typeof packetsFrameSchema>;
export type LiveSyncPreviewClearReason = z.infer<typeof previewClearReasonSchema>;
export type LiveSyncPreviewClearFrame = z.infer<typeof previewClearFrameSchema>;
export type LiveSyncHeartbeatFrame = z.infer<typeof heartbeatFrameSchema>;
export type LiveSyncFrame = z.infer<typeof liveSyncFrameSchema>;

export function formatLiveSyncCursor(streamId: string, seq: number): string {
  return `${streamId}:${seq}`;
}

export function parseLiveSyncCursor(raw: string | undefined): { streamId: string; seq: number } | null {
  if (!raw || !cursorSchema.safeParse(raw).success) return null;
  const split = raw.indexOf(":");
  const seq = Number(raw.slice(split + 1));
  if (!Number.isSafeInteger(seq) || seq < 0) return null;
  return { streamId: raw.slice(0, split), seq };
}

export function parseLiveSyncFrame(raw: string): LiveSyncFrame | null {
  if (!raw || Buffer.byteLength(raw, "utf8") > LIVE_SYNC_MAX_FRAME_BYTES) return null;
  try {
    const parsed = liveSyncFrameSchema.safeParse(parseJson(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
