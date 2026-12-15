// Only small, re-encoded previews cross the room boundary. Never a path or URL from another PC.
export const PORTRAIT_BYTES = 4096;
export const PORTRAIT_PREFIX = "data:image/webp;base64,";
export function isRoomPortrait(value: unknown): value is string {
  return typeof value === "string" && value.length <= PORTRAIT_BYTES && value.startsWith(PORTRAIT_PREFIX)
    && /^UklGR[g-v][A-Za-z0-9+/]{9,}={0,2}$/.test(value.slice(PORTRAIT_PREFIX.length));
}
