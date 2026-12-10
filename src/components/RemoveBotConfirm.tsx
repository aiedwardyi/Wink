// Every Remove that takes a bot out of a group asks first, in the one dialog. Rows get an asked remove, never a bare one.
import { useState } from "react";

import { useI18n } from "@/lib/i18n";
import { usePresence } from "@/lib/use-presence";

import { ConfirmDialog } from "./ConfirmDialog";

const ASK = Symbol("ask");
/** Opens the confirm. Only useRemoveBotConfirm makes one, so no row can take a bot out without asking. */
export type AskedRemove = { readonly [ASK]: () => void };

/** `dialog` lives with the list, not the row, so it still fades out after the removed row is gone. */
export function useRemoveBotConfirm() {
  const { t } = useI18n();
  const [asking, setAsking] = useState<{ name: string; remove: () => void } | null>(null);
  const confirm = usePresence(asking);
  const ask = (name: string, remove: () => void): AskedRemove => ({ [ASK]: () => setAsking({ name, remove }) });
  const dialog = confirm.mounted && confirm.value && (
    <ConfirmDialog
      closing={confirm.closing}
      title={t("teamRoom.removeTitle", { name: confirm.value.name })}
      body={t("room.removeBotBody")}
      confirmLabel={t("teamRoom.remove")}
      onCancel={() => setAsking(null)}
      onConfirm={() => {
        setAsking(null);
        confirm.value!.remove();
      }}
    />
  );
  return { ask, dialog };
}

export function RemoveBotButton({ label, remove }: { label: string; remove: AskedRemove }) {
  const { t } = useI18n();
  return (
    <button
      type="button"
      onClick={remove[ASK]}
      aria-label={label}
      className="-mr-2 shrink-0 rounded-md px-2 py-1 text-[12px] text-ink-secondary hover:bg-danger/10 hover:text-danger"
    >
      {t("teamRoom.remove")}
    </button>
  );
}
