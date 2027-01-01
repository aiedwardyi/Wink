import { useEffect, useId, useRef, useState } from "react";
import { BriefcaseBusiness, ChevronRight, FolderInput, Pencil, RotateCcw, Trash2 } from "lucide-react";
import { sameName, validName, type BinItem } from "../../shared/folders-pane";
import { isImeKey } from "@/lib/composer-enter";
import { binItems, byName, copyDropped, dateText, deleteEntry, fileType, folderTree, moveEntry, nameOf, parentOf, pathText, renameEntry, restoreEntry, sizeText, within, type Dropped } from "@/lib/folders-pane";
import { CARD_BUTTON } from "@/lib/button-style";
import { useSavedField } from "@/lib/saved-field";
import { useI18n } from "@/lib/i18n";
import { serverWords } from "@/lib/server-error-text";
import { ConfirmDialog } from "./ConfirmDialog";

export type Problem = "folders.invalid" | "folders.inUse" | "folders.busy" | "folders.failed";
export type Done = "folders.copied" | "folders.moved" | "folders.renamed" | "folders.restored" | "folders.binned";
export interface Edit { kind: "rename" | "move" | "delete"; path: string; dir: boolean; to?: string }
export interface Drop { dropped: Dropped; to: string; incoming: boolean }
/** Names already in a folder, when its listing is at hand. */
export type Names = (folder: string) => readonly string[] | undefined;

/** The words for a failed call; the server answers with a code. */
function problemOf(error: unknown): Problem {
  const code = serverWords(error);
  return code === "busy" ? "folders.busy" : code === "exists" ? "folders.inUse" : code === "invalid" ? "folders.invalid" : "folders.failed";
}

export function EntryIcon({ name, dir, open, big }: { name: string; dir: boolean; open?: boolean; big?: boolean }) {
  if (dir) return <i className="folders-folder" data-open={open || undefined} data-big={big || undefined} aria-hidden="true" />;
  const { label, tone } = fileType(name);
  return <i className="folders-doc" data-tone={tone} data-type={label} data-big={big || undefined} aria-hidden="true" />;
}

function Subject({ name, dir, where }: { name: string; dir: boolean; where: string }) {
  return (
    <div className="folders-subject">
      <EntryIcon name={name} dir={dir} big />
      <div className="folders-grow"><b className="folders-clip">{name}</b><div className="folders-small folders-clip">{where}</div></div>
    </div>
  );
}

function Route({ bot, path }: { bot: string; path: string }) {
  return (
    <div className="folders-dest">
      <BriefcaseBusiness size={15} aria-hidden="true" />
      {[bot, ...(path ? path.split("/") : [])].map((name, at) => (
        <span key={at} className="folders-dest-step">{at > 0 && <ChevronRight size={13} aria-hidden="true" />}<span className="folders-clip">{name}</span></span>
      ))}
    </div>
  );
}

const depth = (folder: string) => folder ? folder.split("/").length : 0;

export function EditDialog({ edit, botId, botName, platform = "win32", names, onDone, onCancel }: { edit: Edit; botId: string; botName: string; platform?: string; names: Names; onDone: (path: string | null, done: Done) => void; onCancel: () => void }) {
  const { t } = useI18n();
  const id = useId();
  const [renamed, setRenamed] = useState<string>();
  const name = nameOf(renamed ?? edit.path);
  const from = parentOf(edit.path);
  const cut = !edit.dir && name.lastIndexOf(".") > 0 ? name.lastIndexOf(".") : name.length;
  const ext = name.slice(cut);
  const fileName = useSavedField(`rename:${botId}:${renamed ?? edit.path}`);
  const stem = fileName.draft ?? name.slice(0, cut);
  const [to, setTo] = useState(edit.to);
  const [folders, setFolders] = useState<string[] | null>(null);
  const [failed, setFailed] = useState<Problem | null>(null);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (edit.kind !== "rename") return;
    // The dialog puts focus on Cancel as it opens; the name box takes it right after.
    const frame = requestAnimationFrame(() => {
      input.current?.focus();
      input.current?.select();
    });
    return () => cancelAnimationFrame(frame);
  }, [edit.kind]);

  useEffect(() => {
    if (edit.kind !== "move" || edit.to !== undefined) return;
    let live = true;
    folderTree(botId).then(
      (tree) => live && setFolders(["", ...tree.folders].sort((a, b) => byName(pathText(botName, a), pathText(botName, b)))),
      () => live && setFailed("folders.failed"),
    );
    return () => { live = false; };
  }, [botId, botName, edit.kind, edit.to]);

  const next = stem + ext;
  const blocked = (folder: string) => folder === from || (edit.dir && within(edit.path, folder));
  const clash = (folder: string, wanted: string, self?: string) => names(folder)?.some((other) => other !== self && sameName(other) === sameName(wanted)) ?? false;
  let problem: Problem | null = null;
  let ready = !busy;
  if (edit.kind === "rename") {
    if (!validName(next, platform) || (platform === "win32" && !validName(stem, platform))) problem = "folders.invalid";
    else if (clash(from, next, name)) problem = "folders.inUse";
    ready &&= next !== name;
  } else if (edit.kind === "move") {
    ready &&= to !== undefined && !blocked(to);
    if (ready && to !== undefined && clash(to, name)) problem = "folders.inUse";
  }
  ready &&= !problem && (!failed || failed === "folders.failed" || failed === "folders.inUse");
  problem ??= failed;

  const apply = async () => {
    if (!ready) return;
    const done = fileName.begin();
    if (!done) return;
    const submitted = fileName.capture();
    setBusy(true);
    try {
      if (edit.kind === "rename") {
        const saved = fileName.receipt();
        const { path } = await renameEntry(botId, renamed ?? edit.path, next);
        if (!saved(() => onDone(path, "folders.renamed"))) {
          fileName.move(`rename:${botId}:${path}`);
          setRenamed(path);
          setBusy(false);
        }
      } else if (edit.kind === "move" && to !== undefined) onDone((await moveEntry(botId, edit.path, to)).path, "folders.moved");
      else {
        await deleteEntry(botId, edit.path);
        onDone(null, "folders.binned");
      }
    } catch (error) {
      submitted.settle(() => setFailed(problemOf(error)));
      setBusy(false);
    } finally {
      done();
    }
  };

  const Icon = edit.kind === "rename" ? Pencil : edit.kind === "move" ? FolderInput : Trash2;
  const title = edit.kind === "rename" ? t(edit.dir ? "folders.renameFolder" : "folders.renameFile") : edit.kind === "move" ? t(edit.dir ? "folders.moveFolder" : "folders.moveFile") : t("folders.deleteTitle");
  return (
    <ConfirmDialog
      title={<span className="folders-title"><Icon size={19} aria-hidden="true" />{title}</span>}
      confirmLabel={edit.kind === "rename" ? t("folders.rename") : edit.kind === "move" ? t("folders.moveHere") : t("folders.delete")}
      cancelLabel={t("folders.cancel")}
      danger={edit.kind === "delete"}
      confirmDisabled={!ready}
      onConfirm={() => void apply()}
      onCancel={() => {
        fileName.change(null);
        if (renamed) onDone(renamed, "folders.renamed");
        else onCancel();
      }}
    >
      <div className="folders-edit">
        <Subject name={name} dir={edit.dir} where={pathText(botName, from)} />
        {edit.kind === "rename" && <>
          <label className="folders-small" htmlFor={id}>{t("folders.newName")}</label>
          <div className="folders-newbox">
            <input
              id={id}
              ref={input}
              value={stem}
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => { fileName.change(event.target.value); setFailed(null); }}
              onKeyDown={(event) => {
                if (event.key !== "Enter" || isImeKey(event.nativeEvent)) return;
                event.preventDefault();
                void apply();
              }}
            />
            {ext && <span className="folders-ext">{ext}</span>}
          </div>
        </>}
        {edit.kind === "move" && <>
          <div className="folders-small">{t("folders.destination")}</div>
          {edit.to !== undefined
            ? <div className="folders-dest-line"><EntryIcon name="" dir /><span>{pathText(botName, edit.to)}</span></div>
            : <div className="folders-location" role="group" aria-label={t("folders.destination")}>
              {folders?.map((folder) => (
                <button key={folder} type="button" aria-pressed={to === folder} disabled={blocked(folder)} title={pathText(botName, folder)} style={{ paddingLeft: 10 + Math.min(16 * depth(folder), 90) }} onClick={() => { setTo(folder); setFailed(null); }}>
                  <EntryIcon name="" dir />
                  <span className="folders-clip folders-grow">{folder ? nameOf(folder) : botName}</span>
                  {folder === from && <span className="folders-small">{t("folders.current")}</span>}
                </button>
              ))}
            </div>}
        </>}
        {problem && <p className="folders-warning" role="alert">{t(problem)}</p>}
        {edit.kind !== "rename" && <p className="folders-message">{edit.kind === "delete" ? t("folders.deleteNote") : t(edit.dir ? "folders.moveFolderNote" : "folders.moveFileNote")}</p>}
      </div>
    </ConfirmDialog>
  );
}

export function BinDialog({ botId, botName, onRestored, onCancel }: { botId: string; botName: string; onRestored: (path: string) => void; onCancel: () => void }) {
  const { t, locale } = useI18n();
  const [items, setItems] = useState<BinItem[] | null>(null);
  const [failed, setFailed] = useState<Problem | null>(null);
  const [warn, setWarn] = useState<Record<string, "folders.restoreTaken" | "folders.restoreGone" | Problem>>({});
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    binItems(botId).then((all) => live && setItems(all), (error) => live && setFailed(problemOf(error)));
    return () => { live = false; };
  }, [botId]);
  const restore = async (item: BinItem) => {
    setBusy(true);
    try {
      onRestored((await restoreEntry(botId, item.id)).path);
    } catch (error) {
      setBusy(false);
      const code = serverWords(error);
      setWarn((all) => ({ ...all, [item.id]: code === "exists" ? "folders.restoreTaken" : code === "gone" ? "folders.restoreGone" : problemOf(error) }));
    }
  };
  return (
    <ConfirmDialog title={<span className="folders-title"><Trash2 size={19} aria-hidden="true" />{t("folders.bin")}</span>} cancelLabel={t("folders.close")} onCancel={onCancel}>
      <div className="folders-bin-list">
        {failed && <p className="folders-warning" role="alert">{t(failed)}</p>}
        {items?.length === 0 && <p className="folders-message">{t("folders.binEmpty")}</p>}
        {items?.map((item) => (
          <div key={item.id} className="folders-bin-row">
            <div className="folders-bin-line">
              <Subject name={nameOf(item.path)} dir={false} where={`${pathText(botName, parentOf(item.path))} · ${dateText(item.deleted, locale)}`} />
              <button type="button" className={`${CARD_BUTTON} folders-restore`} disabled={item.gone || busy} onClick={() => void restore(item)}><RotateCcw size={14} aria-hidden="true" />{t("folders.restore")}</button>
            </div>
            {item.gone && !warn[item.id] && <p className="folders-message">{t("folders.restoreGone")}</p>}
            {warn[item.id] && <p className="folders-warning" role="alert">{t(warn[item.id])}</p>}
          </div>
        ))}
      </div>
    </ConfirmDialog>
  );
}

export function CopySheet({ drop, botId, botName, names, onDone, onCancel }: { drop: Drop; botId: string; botName: string; names: Names; onDone: (path: string) => void; onCancel: () => void }) {
  const { t } = useI18n();
  const { manifest, from } = drop.dropped;
  const [taken, setTaken] = useState(() => names(drop.to)?.some((other) => sameName(other) === sameName(manifest.name)) ?? false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<Problem | null>(null);
  const files = manifest.files.length;
  const dirs = manifest.dirs.length;
  const kind = manifest.dir
    ? [files === 1 ? t("folders.fileOne") : t("folders.fileCount", { count: files }), dirs === 0 ? "" : dirs === 1 ? t("folders.dirOne") : t("folders.dirCount", { count: dirs })]
    : [fileType(manifest.name).label, sizeText(manifest.files[0]?.size)];
  const inside = manifest.dir
    ? [...manifest.dirs.map((path) => ({ path, dir: true })), ...manifest.files.map(({ path }) => ({ path, dir: false }))]
      .filter(({ path }) => depth(path) <= 2).sort((a, b) => byName(a.path, b.path)).slice(0, 6)
    : [];
  const copy = async () => {
    setBusy(true);
    try {
      onDone((await copyDropped(botId, drop.to, drop.dropped)).path);
    } catch (error) {
      setBusy(false);
      if (serverWords(error) === "exists") setTaken(true);
      else setFailed(problemOf(error));
    }
  };
  return (
    <ConfirmDialog
      title={taken ? t("folders.already") : drop.incoming ? t("folders.copyIncoming") : t("folders.copyTo", { name: nameOf(drop.to) || botName })}
      confirmLabel={t("folders.copyHere")}
      cancelLabel={t(taken ? "folders.close" : "folders.cancel")}
      danger={false}
      confirmDisabled={taken || busy}
      onConfirm={() => void copy()}
      onCancel={onCancel}
    >
      <div className="folders-sheet">
        <div className="folders-source">
          <EntryIcon name={manifest.name} dir={manifest.dir} big />
          <div className="folders-grow"><b className="folders-clip">{manifest.name}</b><div className="folders-small folders-clip">{[from, ...kind].filter(Boolean).join(" · ")}</div></div>
        </div>
        {inside.length > 0 && <div className="folders-children">
          {inside.map(({ path, dir }) => <div key={path} className="folders-child" data-deep={depth(path) > 1 || undefined}><EntryIcon name={nameOf(path)} dir={dir} /><span className="folders-clip">{nameOf(path)}</span></div>)}
        </div>}
        <div className="folders-small">{t("folders.destination")}</div>
        <Route bot={botName} path={drop.to} />
        {failed && <p className="folders-warning" role="alert">{t(failed)}</p>}
        <p className="folders-message">{taken ? t("folders.duplicate") : from ? t("folders.stays", { folder: from }) : t("folders.staysHere")}</p>
      </div>
    </ConfirmDialog>
  );
}
