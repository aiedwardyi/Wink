import { cn } from "./cn";

// The accent pill on an example that stands in for the user's own content until they have some.
export const DEMO_CHIP = "flex h-4 items-center rounded-full bg-accent px-1.5 text-[10px] font-semibold leading-none text-accent-ink";

/** The quiet pill for something true of a row, in the accent's own tint. */
export const SOFT_CHIP = "inline-flex h-[17px] shrink-0 items-center rounded-full bg-accent/17 px-[7px] text-[10.5px] font-semibold leading-none text-accent-text";

/** Beside the answer a bot would pick itself. */
export const RECOMMENDED_CHIP = cn(DEMO_CHIP, "inline-flex h-[18px] shrink-0 bg-card px-2 align-[1px] text-[11px] text-success ring-1 ring-inset ring-success/35");
