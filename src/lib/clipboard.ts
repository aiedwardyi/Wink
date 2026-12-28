import { useOptionalStoreDispatch } from "@/state/store";
import { useI18n } from "./i18n";

/** Copies a text: true once the clipboard took it, else the person is told here. */
export function useCopyText() {
  const { t } = useI18n();
  const dispatch = useOptionalStoreDispatch();
  return async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      dispatch?.({ type: "error", message: t("chat.copyFailed") });
      return false;
    }
  };
}
