import { z } from "zod";

import { credentialConfigPatch, isCredentialTargetId, isCustomCredentialId } from "../shared/credential-request.ts";
import { parseConfigPatch } from "./config.ts";
import type { TerminalBridgeAccess } from "./terminal-snapshot.ts";

const inputSchema = z.object({
  target: z.string().refine((id) => isCredentialTargetId(id) || isCustomCredentialId(id) || id === "composioApiKey" || id === "openaiCompatKey"),
  value: z.string().trim().max(8_192),
  card: z.object({ botId: z.string(), threadId: z.string(), messageId: z.string() }).optional(),
});
const confirmationSchema = z.object({ saved: z.literal(true) });
const rejectionSchema = z.object({ error: z.literal("credential-rejected") });
type SaveReply = { status: number; body: { saved: true } | { error: string } };

// One save per credential at a time: a box's open check and its write land as one step,
// so a save still waiting on the desktop can't land after the box that replaced it.
const saving = new Map<string, Promise<unknown>>();
function oneAtATime(target: string, work: () => Promise<SaveReply>): Promise<SaveReply> {
  const turn = (saving.get(target) ?? Promise.resolve()).then(work);
  const done = turn.catch(() => {});
  saving.set(target, done);
  void done.then(() => { if (saving.get(target) === done) saving.delete(target); });
  return turn;
}

export async function credentialSaveResponse(
  access: TerminalBridgeAccess | null,
  input: unknown,
  fetchImpl: typeof fetch = fetch,
  cardSecret: (card: { botId: string; threadId: string; messageId: string }) => { dismissed?: boolean; retired?: boolean } | undefined = () => undefined,
): Promise<SaveReply> {
  const parsed = inputSchema.safeParse(input);
  if (!parsed.success) return { status: 400, body: { error: "invalid-credential" } };
  return oneAtATime(parsed.data.target, () => saveNow(access, parsed.data, fetchImpl, cardSecret));
}

async function saveNow(
  access: TerminalBridgeAccess | null,
  { target, value, card }: z.infer<typeof inputSchema>,
  fetchImpl: typeof fetch,
  cardSecret: (card: { botId: string; threadId: string; messageId: string }) => { dismissed?: boolean; retired?: boolean } | undefined,
): Promise<SaveReply> {
  // A box asked again below must not overwrite the key its replacement saved.
  if (card) {
    const secret = cardSecret(card);
    if (!secret || secret.dismissed || secret.retired) return { status: 409, body: { error: "credential-request-closed" } };
  }
  try {
    if (isCredentialTargetId(target)) {
      parseConfigPatch(credentialConfigPatch(target, value));
    } else if (isCustomCredentialId(target)) {
      const patch = parseConfigPatch({ customKeys: { [target.slice(7)]: value ? JSON.parse(value) : null } });
      if (value && !patch.customKeys?.[target.slice(7)]?.key.trim()) throw new Error("invalid-credential");
    } else {
      parseConfigPatch(target === "composioApiKey" ? { composio: { apiKey: value } } : { openaiCompat: { key: value } });
    }
  } catch {
    return { status: 400, body: { error: "invalid-credential" } };
  }
  if (!access) return { status: 503, body: { error: "desktop-unavailable" } };
  try {
    const response = await fetchImpl(`${access.url}/v1/credentials`, {
      method: "POST",
      headers: { authorization: `Bearer ${access.token}`, "content-type": "application/json" },
      redirect: "error",
      body: JSON.stringify({ target, value }),
      signal: AbortSignal.timeout(30_000),
    });
    const body = await response.json();
    if (response.status === 400 && rejectionSchema.safeParse(body).success) {
      return { status: 400, body: { error: "credential-rejected" } };
    }
    if (!response.ok || !confirmationSchema.safeParse(body).success) {
      return { status: 503, body: { error: "credential-save-failed" } };
    }
    return { status: 200, body: { saved: true } };
  } catch (error) {
    if (error instanceof Error && error.name === "TimeoutError") {
      return { status: 503, body: { error: "credential-save-timeout" } };
    }
    return { status: 503, body: { error: "desktop-unavailable" } };
  }
}
