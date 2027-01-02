import type { ComponentProps } from "react";
import { useI18n } from "@/lib/i18n";
import { ResizeEdge } from "./ResizeEdge";

export function PaneEdge(props: Omit<ComponentProps<typeof ResizeEdge>, "label">) {
  const { t } = useI18n();
  return <ResizeEdge {...props} label={t("show.resizePane")} />;
}
