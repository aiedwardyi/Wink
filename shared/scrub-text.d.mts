export interface ScrubContext {
  home: string;
  user: string;
  /** Wink's own folder: its file names stay readable. */
  app?: string;
}
export function scrubText(text: string, ctx: ScrubContext, redact: (text: string) => string): string;
