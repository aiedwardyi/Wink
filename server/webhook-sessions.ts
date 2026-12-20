import { randomUUID } from "node:crypto";
import { CommsCallers } from "./comms-caller.ts";
import type { ProviderAdapter, ProviderInstance, RuntimeEvent, SendTurnInput } from "./contracts.ts";
import { EventBus } from "./harness/bus.ts";
import { turnRegistry } from "./turn-registry.ts";

export function webhookSession(botId: string, threadId: string) {
  const key = "webhook-" + randomUUID();
  return { key, botId, threadId, token: new CommsCallers().token(botId, key) };
}

type Session = ReturnType<typeof webhookSession> & {
  adapter: ProviderAdapter;
  cwd?: string;
  readOnly?: true;
  requests: Set<string>;
  background: boolean;
};

export interface CommsSource {
  botId: string;
  threadId: string;
  webhook?: true;
  backgroundKey?: string;
  readOnly?: true;
}

class SessionCallers extends CommsCallers {
  readonly helpers = new Map<string, Session>();

  override resolve(header: string | string[] | undefined): CommsSource | undefined {
    const session = header && !Array.isArray(header) && this.helpers.get(header);
    if (!session) return super.resolve(header);
    return { botId: session.botId, threadId: session.threadId, webhook: true, readOnly: session.readOnly, backgroundKey: session.background ? session.key : undefined };
  }
}

// The provider owns the temporary key. The transcript and its controls still use the chat.
export class WebhookSessions extends EventBus {
  readonly callers = new SessionCallers();
  private sessions = new Map<string, Session>();
  private attached = new WeakSet<ProviderAdapter>();
  readonly origin = new WeakMap<RuntimeEvent, Pick<Session, "botId" | "background" | "cwd" | "readOnly">>();
  backgroundReply?: (threadId: string, botId: string, text: string) => void;
  backgroundSettled?: (threadId: string, turnId: string, ok: boolean) => void;

  async send(adapter: ProviderAdapter, input: SendTurnInput, credentials: ReturnType<typeof webhookSession>) {
    const session = { ...credentials, adapter, cwd: input.cwd, readOnly: input.readOnly, requests: new Set<string>(), background: false };
    this.sessions.set(session.key, session);
    this.callers.helpers.set("Bearer " + session.token, session);
    try {
      return await adapter.sendTurn({ ...input, threadId: session.key, hosted: true, resumeCursor: undefined, resumeFallback: undefined, attended: false, webhook: true });
    } catch (error) {
      this.close(session);
      throw error;
    }
  }

  private close(session: Session, ok = false) {
    this.sessions.delete(session.key);
    this.callers.helpers.delete("Bearer " + session.token);
    if (session.background) {
      turnRegistry.settle(session.key);
      this.backgroundSettled?.(session.threadId, session.key, ok);
    }
  }

  override attach(instances: ProviderInstance[]) {
    super.attach(instances);
    for (const { adapter } of instances) {
      if (this.attached.has(adapter)) continue;
      this.attached.add(adapter);
      const active = (thread: string) => {
        for (const session of this.sessions.values()) {
          if (session.adapter === adapter && session.threadId === thread && !session.background) return session.key;
        }
        return thread;
      };
      const respond = adapter.respondToRequest.bind(adapter);
      adapter.respondToRequest = (thread, id, decision) => {
        for (const session of this.sessions.values()) {
          if (session.adapter === adapter && session.threadId === thread && session.requests.delete(id)) return respond(session.key, id, decision);
        }
        return respond(thread, id, decision);
      };
      const interrupt = adapter.interruptTurn.bind(adapter);
      adapter.interruptTurn = (thread, turn) => interrupt(active(thread), turn);
      const end = adapter.endTurn?.bind(adapter);
      if (end) adapter.endTurn = (thread, turn) => end(active(thread), turn);
      const has = adapter.hasSession.bind(adapter);
      adapter.hasSession = thread => has(active(thread));
      const steer = adapter.steer?.bind(adapter);
      if (steer) adapter.steer = (thread, ...args) => active(thread) === thread ? steer(thread, ...args) : Promise.resolve(false);
      const effort = adapter.applyEffort?.bind(adapter);
      if (effort) adapter.applyEffort = (thread, value) => effort(active(thread), value);
    }
  }

  override publish(event: RuntimeEvent) {
    const session = this.sessions.get(event.threadId);
    if (!session) {
      if (!/^webhook-[a-f0-9-]{36}$/.test(event.threadId)) super.publish(event);
      return;
    }
    if (event.type === "session.started") return;
    if (event.type === "session.exited") return this.close(session, !event.reason);
    if (session.background && event.type !== "request.opened" && event.type !== "turn.completed") {
      if (event.type === "item.completed" && event.itemType === "assistant_text" && !event.summarized) {
        this.backgroundReply?.(session.threadId, session.botId, event.text);
      }
      return;
    }
    const mapped = { ...event, threadId: session.threadId };
    if (mapped.type === "request.opened") {
      if (mapped.requestId) session.requests.add(mapped.requestId);
      mapped.webhook = mapped.unattended = true;
      if (session.background) mapped.background = true;
    }
    if (mapped.type === "turn.completed") {
      const late = session.background;
      if (session.adapter.hasWebhookBackgroundWork?.(session.key)) {
        const turn = mapped.turnId && turnRegistry.get(mapped.turnId);
        if (!late && turn) turnRegistry.start(session.key, { ...turn, threadId: session.key, attended: false });
        session.background = true;
      } else this.close(session, mapped.ok && mapped.stopReason !== "cancelled" && mapped.stopReason !== "interrupted");
      if (late) return;
      delete mapped.acceptedSession;
    }
    const { botId, cwd, readOnly, background } = session;
    this.origin.set(mapped, { botId, cwd, readOnly, background });
    super.publish(mapped);
  }
}
