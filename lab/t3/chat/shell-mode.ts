export type LabMode = "wink" | "native";

declare global {
  interface Window { __winkT3Lab?: LabMode }
}

export function checkLabMode(mode: LabMode) {
  if ((mode !== "wink" && mode !== "native") || window.ogb || window !== window.top ||
      location.protocol !== "http:" || location.hostname !== "127.0.0.1" || !location.port) {
    throw new Error("Expected an isolated chat preview");
  }
}

// Validate the Wink entry before its tab-local storage module runs.
export const winkMode = window.__winkT3Lab;
if (winkMode !== undefined) {
  checkLabMode(winkMode);
  if (winkMode !== "wink" || location.pathname !== "/") throw new Error("Expected the Wink bridge page");
}
