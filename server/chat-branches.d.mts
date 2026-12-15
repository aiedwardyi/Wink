import type { IncomingMessage, ServerResponse } from "node:http";
import type { Store } from "./store.ts";

export function chatBranch(req: IncomingMessage, res: ServerResponse, botId: string, root: string,
  store: Store, skip: () => ReadonlySet<string>): Promise<void>;
