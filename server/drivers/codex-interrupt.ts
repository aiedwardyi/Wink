interface Notification {
  method: string;
  params?: {
    turnId?: string;
    turn?: { id?: string };
    item?: { type?: string };
  };
}

// Keep read receipts and accounting, but never seal or extend the visible reply.
export function acceptDuringInterrupt({ method, params }: Notification, turnId: string | null): boolean {
  if (params?.turnId && params.turnId !== turnId) return false;
  switch (method) {
    case "turn/completed":
      return !params?.turn?.id || params.turn.id === turnId;
    case "item/started":
      return params?.item?.type === "userMessage";
    case "error":
    case "thread/tokenUsage/updated":
    case "account/rateLimits/updated":
      return true;
    default:
      return false;
  }
}
