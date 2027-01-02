import { onTestFinished, vi } from "vitest";

/** Advance both clocks. A change to Date alone models a PC clock correction. */
export function setTestTime(at: number) {
  vi.setSystemTime(at);
  const clock = vi.spyOn(performance, "now").mockReturnValue(at - performance.timeOrigin);
  onTestFinished(() => clock.mockRestore());
}
