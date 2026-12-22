// Character motion: the few playful one-offs that keep their own timing instead of
// the tokens in motion.ts. Transform and opacity only, off under reduced motion.
export const SWING_MS = 480;
export const SWING_EASE = "cubic-bezier(0.25, 0.1, 0.25, 1)";
export const MIST_MS = 700;
export const MIST_DELAY_MS = 60;
export const MIST_EASE = "cubic-bezier(.4, 0, .2, 1)";
export const SPECKS_MS = 760;
export const SPECKS_DELAY_MS = 100;
export const SPECKS_EASE = "ease-out";

export const QUICK_OPEN_MS = 210;
export const QUICK_SPRING = "cubic-bezier(0.22, 1, 0.36, 1)";
export const QUICK_THUMB_MS = 240;
export const QUICK_BAR_MS = 300;
export const QUICK_BAR_STAGGER_MS = 24;
export const QUICK_BAR_BREATHE_STAGGER_MS = 90;
export const QUICK_POP_MS = 240;
export const QUICK_MAX_RING_A_MS = 560;
export const QUICK_MAX_RING_B_MS = 640;
export const QUICK_MAX_RING_B_DELAY_MS = 70;
export const QUICK_MAX_SWEEP_MS = 520;
export const QUICK_MAX_SPARK_MS = 580;
export const QUICK_MAX_SPARK_STAGGER_MS = 16;
export const QUICK_OUT_EASE = "cubic-bezier(0.16, 1, 0.3, 1)";
export const QUICK_FLOURISH_MS = 860;
export const QUICK_FLOURISH_SHEEN_MS = 740;
export const QUICK_FLOURISH_EASE = "cubic-bezier(0.22, 1, 0.36, 1)";

// The Plan page: a step's circle closes, its line runs on, then it slides into the pile while the next step opens.
// The fades start and last as in the drawing, counted from the start of the slide.
export const PLAN_EASE = "cubic-bezier(.65, 0, .35, 1)";
export const PLAN_DRAW_EASE = "cubic-bezier(.33, 1, .68, 1)";
export const PLAN_SLIDE_MS = 500;
export const PLAN_LEAVE_MS = 206;
export const PLAN_OUT_MS = 241;
export const PLAN_IN_DELAY_MS = 211;
export const PLAN_IN_MS = 105;
export const PLAN_LAND_DELAY_MS = 241;
export const PLAN_LAND_MS = 143;
export const PLAN_DIGIT_DELAY_MS = 222;
export const PLAN_DIGIT_MS = 111;
