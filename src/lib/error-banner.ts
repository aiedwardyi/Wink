import { chatBannerError } from "./error-text";
import { ServerError } from "./server-error-text";

export function createErrorBanner(publish: (message: string | null, raw?: string) => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let shown = false;
  let held = false;
  const dispose = () => clearTimeout(timer);
  const wait = () => {
    dispose();
    if (shown && !held) timer = setTimeout(() => { shown = false; publish(null); }, 6000);
  };
  return {
    dispose,
    show(cause: unknown) {
      const message = chatBannerError(cause);
      if (!message) return;
      if (cause instanceof ServerError) publish(message, cause.raw);
      else publish(message);
      shown = true;
      wait();
    },
    /** While the pointer is on the banner or its Details is open it stays; 6 s after both let go it hides. */
    hold(on: boolean) {
      held = on;
      wait();
    },
  };
}
