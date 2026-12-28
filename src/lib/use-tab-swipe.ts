import type { RefObject } from "react";
import { hapticTick } from "./phone-swipe";
import { useTabSlide, type Step, type Turn } from "./use-tab-slide";

export function useTabSwipe(panel: RefObject<HTMLElement | null>, active: string | null, turn: (step: Step) => Turn | undefined, moving?: (on: boolean) => void) {
  useTabSlide(panel, active, turn, moving, hapticTick);
}
