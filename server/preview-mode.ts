// Wink Preview runs beside regular Wink on a copy of the same profile. Work that
// acts as this PC outside the app (schedules, phone access, rooms on other PCs,
// team claims) stays with regular Wink. Only the Preview bootstrap sets the flag.
export function isPreview(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.WINK_PREVIEW === "1";
}
