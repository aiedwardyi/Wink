import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";

import { writeFileAtomic } from "./atomic.ts";
import { DATA_DIR } from "./config.ts";
import { EFFORT_LEVELS } from "./contracts.ts";
import { saveOnStartup } from "./save-defer.ts";

const rowSchema = z.object({
  id: z.string(), botId: z.string(), threadId: z.string(), ownerDeviceId: z.string(),
  selection: z.object({ instanceId: z.string(), model: z.string(), effort: z.enum(EFFORT_LEVELS).optional(), mode: z.enum(["automatic", "pinned"]).optional() }),
  controlKey: z.string(), turnId: z.string(), messageId: z.string(),
  loginKey: z.string().optional(), generation: z.number().optional(),
  // Unlike controlKey this excludes Main. A stranded claim stays manual on its original login.
  requestKey: z.string().optional(), priorControlKey: z.string().optional(), effectiveModel: z.string().optional(),
  // The sign-in the provider turned down with no reset to wait for.
  refused: z.string().optional(), planModel: z.boolean().optional(),
  declined: z.array(z.object({ id: z.string(), loginKey: z.string(), generation: z.number(), model: z.string(), at: z.number() })).optional(),
  createdAt: z.number(), refusedAt: z.number().optional(), expiresAt: z.number(), resetsAt: z.number().nullable(), nextCheckAt: z.number(),
  probe: z.number().int().nonnegative(), attempts: z.number().int().nonnegative(), weekly: z.boolean(),
  requiredWindows: z.array(z.string()), state: z.enum(["waiting", "dispatching", "manual"]),
  origin: z.object({ userMessageId: z.string().optional(), turnLineId: z.string().optional(), unattended: z.boolean().optional(), webhook: z.boolean().optional(), unshared: z.boolean().optional(), keepGoingWake: z.boolean().optional(), paneNoteWake: z.boolean().optional(), webReader: z.boolean().optional(), routineRunId: z.string().optional(), automationSource: z.enum(["schedule", "manual", "webhook"]).optional(), roomLimitId: z.string().optional(),
    forGuests: z.boolean().optional(), answersGuest: z.boolean().optional(), memberBegan: z.boolean().optional(),
    // A teammate's job goes on under the limits it started with.
    peerTaskId: z.string().optional(), commsDepth: z.number().optional(), commsRoot: z.string().nullable().optional(), commsAsk: z.boolean().optional(), ownerChats: z.boolean().optional(),
    peerForum: z.object({ scope: z.enum(["private", "room", "guest", "closed"]).optional(), sourceThreadId: z.string().optional(), readOnly: z.boolean().optional() }).optional() }),
});
const fileSchema = z.object({ v: z.literal(1), rows: z.array(rowSchema) });
export type LimitWait = z.infer<typeof rowSchema>;
export type UsageWaitView = Pick<LimitWait, "id" | "ownerDeviceId" | "weekly"> & { state: LimitWait["state"] | "finished"; resumesAt: number | null; cancelable?: boolean; account?: string; scanning?: boolean; signedOut?: boolean; free?: boolean };

export class LimitWaitStore {
  private rows: LimitWait[] = [];
  private writing = false;
  readonly file: string;
  private readonly write: typeof writeFileAtomic;

  constructor(file = join(DATA_DIR, "limit-waits.json"), write = writeFileAtomic) {
    this.file = file;
    this.write = write;
    try {
      if (existsSync(file)) this.rows = fileSchema.parse(JSON.parse(readFileSync(file, "utf8"))).rows;
    } catch (error) { console.error("limit-waits: could not load, starting empty", error); }
    if (this.rows.some((row) => row.state === "dispatching")) {
      for (const row of this.rows) if (row.state === "dispatching") row.state = "manual";
      saveOnStartup(() => this.persist(this.rows));
    }
  }

  private persist(rows: LimitWait[]) {
    mkdirSync(dirname(this.file), { recursive: true });
    this.write(this.file, `${JSON.stringify({ v: 1, rows })}\n`, { mode: 0o600 });
  }

  all(): readonly LimitWait[] { return this.rows; }
  get(id: string): LimitWait | undefined { return this.rows.find((row) => row.id === id); }

  set(row: LimitWait, remove = false): void {
    if (this.writing) throw new Error("limit-waits: reentrant write");
    this.writing = true;
    try {
      const rows = this.rows.filter((item) => item.id !== row.id);
      if (remove && rows.length === this.rows.length) return;
      if (!remove) rows.push(row);
      this.persist(rows);
      this.rows = rows;
    } finally { this.writing = false; }
  }
}
