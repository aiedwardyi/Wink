// Lazy screens, Activity's numbers, first-use faces and the markdown parser, warmed once the first chat is up, so a first open paints like the second.
import { isPhone } from "./phone-swipe";
import { faceWarms } from "./warm-faces";

interface Connection {
  saveData?: boolean;
  type?: string;
}

type Load = () => Promise<unknown>;

function currentConnection() {
  const browser: Navigator & { connection?: Connection } = navigator;
  return browser.connection;
}

export function warmDesktopSettings(load: Load) {
  if (window.ogb || (window.pointDevice && !currentConnection()?.saveData)) void load().catch(() => {});
}

const EXTRAS: Load[] = [
  ...faceWarms,
  () => import("@/components/ChatMarkdown").then((m) => m.warmMarkdown()),
  () => import("@/components/MemoryMap"),
  () => import("@/components/ShowPane").then((m) => m.warmPaneTools()),
  () => import("@/components/ActivityCard").then((m) => m.warmActivity()),
  () => import("@/components/PhoneAccessSettings").then((m) => m.warmRelay()),
];

/** Save-Data warms nothing; a phone off Wi-Fi warms only Settings, since a tap on Usage must not wait on the link. */
export function warmLoads(connection: Connection | undefined, phone: boolean, settings: Load[], rest: Load[]): Load[] {
  if (connection?.saveData) return [];
  if (!phone || !connection?.type || connection.type === "wifi" || connection.type === "unknown") return [...settings, ...rest];
  return settings;
}

/** One load per idle slot, so no warm-up stacks into a long task; returns a cancel. */
export function warmViews(settings: Load[], views: Load[], extras = EXTRAS): () => void {
  const loads = warmLoads(currentConnection(), isPhone(), settings, [...views, ...extras]);
  if (!loads.length) return () => {};
  let idle: number | undefined;
  let timer = 0;
  let cancelled = false;
  const next = (index: number) => {
    if (cancelled || index >= loads.length) return;
    const run = (deadline?: IdleDeadline) => {
      idle = undefined;
      timer = 0;
      if (cancelled) return;
      // An idle callback can time out mid-keystroke.
      const { scheduling } = navigator as Navigator & { scheduling?: { isInputPending?(options: { includeContinuous: boolean }): boolean } };
      if (deadline && (deadline.timeRemaining() < 8 || scheduling?.isInputPending?.({ includeContinuous: true }))) {
        next(index);
        return;
      }
      void loads[index]!().catch(() => {}).finally(() => next(index + 1));
    };
    idle = window.requestIdleCallback?.(run, { timeout: 2000 });
    if (idle == null) timer = window.setTimeout(run, 1);
  };
  next(0);
  return () => {
    cancelled = true;
    if (idle != null) window.cancelIdleCallback?.(idle);
    if (timer) window.clearTimeout(timer);
  };
}
