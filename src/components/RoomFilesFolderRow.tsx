import { useEffect, useState } from "react";

import { useI18n, type MessageKey } from "@/lib/i18n";
import { useIsPhone } from "@/lib/use-phone-swipe";
import { Presence } from "@/lib/use-presence";
import { useWhenBack } from "@/lib/use-when-back";
import { api, useConnected } from "@/state/store";

import { ConfirmDialog } from "./ConfirmDialog";
import { Card, ROW_BUTTON } from "./SettingsPrimitives";

type Folder = { path: string; error: string | null };

export function RoomFilesFolderRow() {
  const { t } = useI18n();
  const phone = useIsPhone();
  const visible = !phone && Boolean(window.ogb?.pickFolder);
  const [folder, setFolder] = useState<Folder | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<MessageKey | null>(null);
  const [stranding, setStranding] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const connected = useConnected();
  useWhenBack(connected, () => { if (!folder) setRefresh((n) => n + 1); });
  useEffect(() => {
    if (!visible) return;
    let alive = true;
    void api("/api/room-files-folder").then((next: Folder) => {
      if (!alive) return;
      setFolder(next);
      setProblem(null);
    }, () => { if (alive) setProblem("teamRoom.folderError"); });
    return () => { alive = false; };
  }, [visible, refresh]);
  const change = async () => {
    if (busy || !folder) return;
    setBusy(true);
    setProblem(null);
    try {
      const path = await window.ogb?.pickFolder?.(folder.path);
      if (path) setFolder(await api("/api/room-files-folder", { method: "PUT", body: JSON.stringify({ path }) }));
    } catch { setProblem("teamRoom.moveFailed"); }
    finally { setBusy(false); }
  };
  if (!visible) return null;
  return (
    <Card>
      <div data-room-files-folder className="flex min-w-0 items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="text-[14px] font-medium text-ink">{t("teamRoom.filesFolder")}</div>
          <div className="mt-1 break-all text-[12px] text-ink-secondary">{folder?.path ?? t("teamRoom.loadingFiles")}</div>
        </div>
        <button type="button" disabled={busy || !folder} onClick={() => (folder?.error ? setStranding(true) : void change())} className={ROW_BUTTON}>
          {t(busy ? "teamRoom.movingFiles" : "teamRoom.changeFolder")}
        </button>
      </div>
      {(problem || folder?.error) && (folder || connected) && <p role="alert" className="mt-2 text-[12px] text-danger">{t(problem ?? "teamRoom.folderError")}</p>}
      <Presence open={stranding}>
        {(closing) => (
          <ConfirmDialog
            closing={closing}
            title={t("teamRoom.strandFilesTitle")}
            body={t("teamRoom.strandFilesBody")}
            confirmLabel={t("teamRoom.changeFolder")}
            onCancel={() => setStranding(false)}
            onConfirm={() => {
              setStranding(false);
              void change();
            }}
          />
        )}
      </Presence>
    </Card>
  );
}
