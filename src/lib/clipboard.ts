import { useOptionalStoreDispatch } from "@/state/store";
import { useI18n } from "./i18n";

/** A missing result means the caller already told the person why there is nothing to copy. */
export function useCopyText() {
  const { t } = useI18n();
  const dispatch = useOptionalStoreDispatch();
  return async (text: string | Promise<string | undefined>) => {
    try {
      if (typeof text !== "string" && typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
        // Safari needs the write during the tap, even when the text is still on its way.
        const data = text.then((value) => {
          if (value === undefined) throw new Error("nothing to copy");
          return new Blob([value], { type: "text/plain" });
        });
        void data.catch(() => {});
        await navigator.clipboard.write([new ClipboardItem({ "text/plain": data })]);
      } else {
        const value = typeof text === "string" ? text : await text;
        if (value === undefined) return false;
        await navigator.clipboard.writeText(value);
      }
      return true;
    } catch {
      if (typeof text !== "string" && await text.catch(() => null) === undefined) return false;
      dispatch?.({ type: "error", message: t("chat.copyFailed") });
      return false;
    }
  };
}
