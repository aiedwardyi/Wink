import { useEffect } from "react";
import { mountGlobalTooltips } from "@/lib/tooltips";

/** Mounts the shared tip layer. */
export function GlobalTooltip() {
  useEffect(() => mountGlobalTooltips(), []);
  return null;
}
