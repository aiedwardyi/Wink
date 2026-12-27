import { useRef, useState, type ReactNode } from "react";

import { useI18n } from "@/lib/i18n";
import { linkedFolder, showFolder, takeTurn } from "@/lib/show-pane";

/** A folder link on a PC without the folder: shows the PC's copy in the pane, or says it could not. */
export function LinkedFolderLink({ folderPath, threadId, children }: { folderPath: string; threadId: string; children?: ReactNode }) {
  const { t } = useI18n();
  const [refused, setRefused] = useState(false);
  const [loading, setLoading] = useState(false);
  const turn = useRef<(() => boolean) | undefined>(undefined);
  const open = async () => {
    const asking = turn.current;
    turn.current = takeTurn();
    if (asking) return;
    setLoading(true);
    setRefused(false);
    const listing = await linkedFolder(threadId, folderPath);
    const here = turn.current();
    turn.current = undefined;
    setLoading(false);
    setRefused(!listing);
    if (listing && here) showFolder(threadId, folderPath, listing);
  };
  return (
    <>
      <button type="button" onClick={() => void open()} aria-busy={loading || undefined} title={folderPath} className="break-words text-left text-accent underline decoration-accent/40 hover:decoration-accent">
        {children}
      </button>
      {refused && <span className="ml-1.5 text-[12px] text-ink-secondary">{t("chat.fileLink.folderFailed")}</span>}
    </>
  );
}
