import type { InstanceInfo } from "@/state/store";
import { defaultModelSelection } from "./default-engine";

const KEPT = "omb-no-ai-yet";

/** Setup was skipped here and no AI has answered since: only the start page's own card asks for one. */
export function noAiYet(instances: InstanceInfo[]) {
  try {
    return localStorage.getItem(KEPT) === "true" && !defaultModelSelection(instances);
  } catch {
    return false;
  }
}

export function keepNoAiYet(on: boolean) {
  try {
    if (on) localStorage.setItem(KEPT, "true");
    else localStorage.removeItem(KEPT);
  } catch {
    /* ignore */
  }
}
