import { z } from "zod";
import { rowKind } from "./path-rows.ts";

export const CONTEXT_COMPACTION_VERSION = 1 as const;

const idSchema = z.string().min(1).max(200);
const versionEnvelopeSchema = z.object({ v: z.number().int().positive() }).passthrough();
const contextCompactionV1Schema = z.object({
  v: z.literal(CONTEXT_COMPACTION_VERSION),
  summary: z.string().trim().min(1).max(32_000),
  coveredThroughId: idSchema,
  firstKeptId: idSchema.nullable(),
  previousCompactionId: idSchema.optional(),
  contextWindow: z.number().int().positive(),
  estimatedTokensBefore: z.number().int().positive(),
  sourceMessageCount: z.number().int().nonnegative(),
  uncoveredIds: z.array(idSchema).optional(),
  forGuests: z.literal(true).optional(),
  deferredMail: z.array(z.object({ id: idSchema, upto: z.number().int().nonnegative() })).optional(),
}).strict();

export type ContextCompactionV1 = z.infer<typeof contextCompactionV1Schema>;

export type ContextCompactionRead =
  | { status: "valid"; value: ContextCompactionV1 }
  | { status: "unsupported"; version: number }
  | { status: "invalid" };

export interface ContextCompactionInput {
  value: unknown;
}

export function readContextCompaction(input: ContextCompactionInput): ContextCompactionRead {
  const version = versionEnvelopeSchema.safeParse(input.value);
  if (!version.success) return { status: "invalid" };
  if (version.data.v !== CONTEXT_COMPACTION_VERSION) {
    return { status: "unsupported", version: version.data.v };
  }
  const parsed = contextCompactionV1Schema.safeParse(input.value);
  return parsed.success ? { status: "valid", value: parsed.data } : { status: "invalid" };
}

const readRows = new WeakMap<object, ContextCompactionRead>();

/** A saved row's summary, read once: a changed row is a new one. */
export function rowCompaction(row: { compaction?: unknown }): ContextCompactionRead {
  const known = readRows.get(row);
  if (known) return known;
  const read = readContextCompaction({ value: row.compaction });
  readRows.set(row, read);
  return read;
}

type SummaryRow = { kind?: string; compaction?: unknown };
export const isSummaryRow = rowKind((row: SummaryRow) => row.kind === "compaction", rowCompaction);
/** A summary for guests lacks rows, so nothing of the team's reads it. */
export const isCompactionRow = rowKind((row: SummaryRow) => {
  if (row.kind !== "compaction") return false;
  const read = rowCompaction(row);
  return read.status !== "valid" || !read.value.forGuests;
}, rowCompaction);
