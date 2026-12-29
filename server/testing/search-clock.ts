import { onTestFinished, vi } from "vitest";

export function searchClock(stamp = "2026-12-29T12:00:00Z", zone?: string) {
  if (zone) vi.stubEnv("TZ", zone);
  vi.useFakeTimers({ now: Date.parse(stamp), toFake: ["Date"] });
  onTestFinished(() => {
    vi.useRealTimers();
    if (zone) vi.unstubAllEnvs();
  });
}
