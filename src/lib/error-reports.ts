import { ERROR_SITES } from "../../shared/error-report.mjs";

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- Anything can be thrown or rejected.
function detail(value: unknown, source: Window & { Error?: ErrorConstructor }) {
  try {
    if (value instanceof (source.Error ?? Error)) return { name: String(value.name), message: String(value.message), stack: String(value.stack ?? "") };
    return { name: "", message: String(value), stack: "" };
  } catch {
    return { name: "", message: "", stack: "" };
  }
}

export function installRendererErrorReports(target: Window = window, host = target) {
  const error = (event: ErrorEvent) => {
    if (event.error) host.ogb?.captureErrorReport?.(ERROR_SITES.rendererError, detail(event.error, target));
  };
  const rejected = (event: PromiseRejectionEvent) =>
    host.ogb?.captureErrorReport?.(ERROR_SITES.rendererRejection, detail(event.reason, target));
  target.addEventListener("error", error);
  target.addEventListener("unhandledrejection", rejected);
  return () => {
    target.removeEventListener("error", error);
    target.removeEventListener("unhandledrejection", rejected);
  };
}
