import { z } from "zod";
import { commitLaunchNote, submittedAgo } from "./launch-note.ts";
import { steadyNow } from "../shared/steady-time.ts";
import type { requestCredentials } from "./phone-auth.ts";
import { apiRequestAuthorized } from "./remote-access.ts";
import type { Store } from "./store.ts";
import { takeEntered, type TerminalBridgeAccess } from "./terminal-snapshot.ts";

type TerminalResumeContext = {
  store: Pick<Store, "bot" | "activeLeaf" | "appendMessage">;
  access: TerminalBridgeAccess | null;
  credentials: ReturnType<typeof requestCredentials>;
  cookie?: string;
  deviceId?: string;
};
type TerminalResumeResponse = {
  status: number;
  body: { resumed: boolean; messageId?: string } | { error: string };
};
const resumeRequest = z.object({ sessionId: z.string().min(1).max(128), afterMessageId: z.string().min(1).max(128).optional(), submittedAgo });

export async function terminalResumeResponse(
  context: TerminalResumeContext,
  botId: string,
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- HTTP bodies are parsed at this boundary.
  input: unknown,
  fetchImpl: typeof fetch = fetch,
): Promise<TerminalResumeResponse> {
  const path = `/api/bots/${encodeURIComponent(botId)}/terminal/resume`;
  const { credentials, store } = context;
  if (!credentials.phoneSession && !apiRequestAuthorized(credentials.bearerOk, context.cookie, credentials.remoteKey, path)) {
    return { status: 401, body: { error: "unauthorized" } };
  }
  const bot = store.bot(botId);
  if (!bot) return { status: 404, body: { error: "no such bot" } };
  const parsed = resumeRequest.safeParse(input);
  if (!parsed.success) return { status: 400, body: { error: "sessionId is required" } };
  const { sessionId, submittedAgo, afterMessageId } = parsed.data;
  const threadId = bot.threadId;
  const submittedAt = takeEntered(botId, sessionId, steadyNow() - submittedAgo);
  const note = await commitLaunchNote({
    access: context.access, botId, threadId, ...(submittedAt === undefined ? { submittedAgo, afterMessageId } : { submittedAt }),
    activeLeaf: id => store.activeLeaf(id),
    appendMessage: (id, text, workerActivity, fields) => store.appendMessage(id, { role: "bot", kind: "launch", text, ...fields, workerActivity, origin: context.deviceId }),
    canResume: run => !!run && run.state !== "working" && store.bot(botId)?.threadId === threadId,
  }, sessionId, true, fetchImpl);
  if ("error" in note) {
    if (note.error === "main terminal") return { status: 200, body: { resumed: false } };
    return { status: 404, body: { error: "Unknown terminal" } };
  }
  if ("skipped" in note) return { status: 200, body: { resumed: false } };
  return { status: 201, body: { resumed: true, messageId: note.messageId } };
}
