import { Suspense } from "react";

import { useActiveCall, useCallNote } from "@/lib/live-call/active";
import { lazyView } from "@/lib/stale-build";

const LiveCallHost = lazyView(() => import("./LiveCallBar").then((m) => ({ default: m.LiveCallHost })));
const CallWidget = lazyView(() => import("./CallWidget").then((m) => ({ default: m.CallWidget })));
export const warmCallSlots = () => Promise.all([LiveCallHost.preload(), CallWidget.preload()]);

// Both load with the first call, so a chat without one pays nothing.
export function CallHostSlot() {
  return useActiveCall() ? <Suspense fallback={null}><LiveCallHost /></Suspense> : null;
}

export function CallWidgetSlot(props: { narrow?: boolean; className?: string }) {
  const note = useCallNote();
  const failure = note && !note.inChat ? note : undefined;
  return useActiveCall() || failure ? <Suspense fallback={null}><CallWidget {...props} failure={failure} /></Suspense> : null;
}
