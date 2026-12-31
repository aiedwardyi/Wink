import { lazyView } from "@/lib/stale-build";

// The first sheet gets it ready before there is a chat to show it.
export const StartCardView = lazyView(() => import("./StartCard"));
