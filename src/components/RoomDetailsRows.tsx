// Room details' folder and who answers, the settings the setup page asked for, and a phone's way into find.
import { AtSign, FolderOpen, Search, Users } from "lucide-react";

import { requestFind } from "@/lib/chat-find";
import { cn } from "@/lib/cn";
import { effectiveDefaultResponder, groupResponseHint } from "@/lib/group-routing";
import { useI18n } from "@/lib/i18n";
import { useSavedField } from "@/lib/saved-field";
import { folderProblem } from "@/lib/folder-error";
import { shortPath } from "@/lib/short-path";
import { api, useStoreDispatch, type Group, type GroupDefaultResponder } from "@/state/store";

import { DETAILS_INPUT, DETAILS_ROW, DetailsLabel } from "./BotDetailsRows";
import { useDesktopCapabilities } from "./DesktopCapabilities";
import { ROW_BUTTON } from "./SettingsPrimitives";
import { RoomBotAvatar, type RoomBotLook } from "./Avatar";
import { AccountPicker } from "./UsageAccounts";

/** The PATCH goes straight to the server: it checks the path, and a refused folder must not stick locally. */
export function RoomFolderRow({ group }: { group: Group }) {
  const { t } = useI18n();
  const home = useDesktopCapabilities().capabilities.host.homeDir;
  const dispatch = useStoreDispatch();
  const { draft, change: setDraft, saving, save: submit, error, setError } = useSavedField(`group:${group.id}:folder`);
  const canPick = Boolean(window.ogb?.pickFolder);
  // undefined = not pinned yet
  const folder = group.pinnedCwd === undefined ? group.cwd : group.pinnedCwd ?? undefined;
  // a turn keeps the folder it began in
  const moved = (group.working || group.busyBotId) && group.tasks?.find((task) => task.threadId === group.threadId)?.leftFolders?.at(-1)?.until;
  const switching = moved && !group.messages.some((message) => message.role === "user" && message.at > moved);

  const save = (cwd: string | null) => submit(async () => {
    const result = await api(`/api/groups/${group.id}`, { method: "PATCH", body: JSON.stringify({ cwd }) });
    if (result?.group) dispatch({ type: "groupPatched", group: result.group });
  }).catch((cause) => setError(folderProblem(cause, t)));
  const pick = async () => {
    const chosen = await window.ogb?.pickFolder?.(folder);
    if (chosen) void save(chosen);
  };

  if (!folder && !canPick && draft === null) return null;
  return (
    <div data-room-folder className={DETAILS_ROW}>
      <div className="flex items-center justify-between gap-3">
        <div className="text-[14px] font-medium text-ink">{t("room.folder")}</div>
        {canPick && (
          <div className="flex shrink-0 items-center gap-2">
            <button type="button" onClick={() => void pick()} disabled={saving} className={cn(ROW_BUTTON, "gap-1.5 text-ink")}>
              <FolderOpen size={13} aria-hidden="true" /> {t("room.chooseEllipsis")}
            </button>
            {folder && (
              <button type="button" onClick={() => void save(null)} disabled={saving} className={ROW_BUTTON}>
                {t("room.clear")}
              </button>
            )}
          </div>
        )}
      </div>
      {canPick ? (
        folder && (
          <div className="mt-1 truncate text-[13px] text-ink" title={folder}>
            {shortPath(folder, home)}
          </div>
        )
      ) : (
        <form
          className="mt-2 flex items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void save((draft ?? folder ?? "").trim() || null);
          }}
        >
          <input
            aria-label={t("room.folder")}
            className={cn(DETAILS_INPUT, "min-w-0")}
            placeholder={t("room.eachBotFolder")}
            value={draft ?? folder ?? ""}
            onChange={(event) => setDraft(event.target.value)}
          />
          <button type="submit" disabled={saving || draft === null} className={ROW_BUTTON}>
            {t("room.save")}
          </button>
        </form>
      )}
      {group.pinnedCwd && <div className="mt-1 text-[12px] text-ink-secondary">{t("room.fixedFolder")}{switching && ` ${t("room.fixedFolderSoon")}`}</div>}
      {error && <div role="alert" className="mt-2 text-[12px] text-danger">{error}</div>}
    </div>
  );
}

const responderValue = (responder: GroupDefaultResponder) => (responder.kind === "member" ? `member:${responder.botId}` : responder.kind);

export function WhoAnswersRow({ group, bots, onPick }: { group: Pick<Group, "defaultResponder" | "dm"> & { id?: string }; bots: (RoomBotLook & { id: string })[]; onPick?: (responder: GroupDefaultResponder) => void }) {
  const { t } = useI18n();
  const dispatch = useStoreDispatch();
  const groupId = group.id;
  const pick = (value: string): GroupDefaultResponder =>
    value === "everyone" || value === "mentions" ? { kind: value } : { kind: "member", botId: value.slice("member:".length) };
  return (
    <div className={DETAILS_ROW}>
      <div className="flex items-center justify-between gap-3">
        <DetailsLabel label={t("room.whoAnswersTitle")} />
        <div data-who-answers className="min-w-0 max-w-[60%]">
          <AccountPicker field label={t("room.whoAnswersTitle")}
            triggerClassName="text-left [@media(pointer:coarse)]:h-auto [@media(pointer:coarse)]:min-h-11 [&_.truncate]:whitespace-normal [&_.truncate]:break-words"
            viewedId={responderValue(effectiveDefaultResponder(group, bots))}
            select={onPick ? (value) => onPick(pick(value)) : groupId ? (value) => dispatch({ type: "patchGroup", groupId, patch: { defaultResponder: pick(value) } }) : undefined}
            accounts={[
              { id: "everyone", name: t("room.everyoneResponds"), icon: <Users size={16} /> },
              ...bots.map((bot) => ({ id: `member:${bot.id}`, name: bot.name, icon: <RoomBotAvatar bot={bot} size={20} /> })),
              { id: "mentions", name: t("room.onlyMentionedMembers"), icon: <AtSign size={16} /> },
            ]} />
        </div>
      </div>
      <p className="mt-1 break-keep text-[12px] leading-relaxed text-ink-secondary">{groupResponseHint(group, bots, t)}</p>
    </div>
  );
}

export function SearchChatRow() {
  const { t } = useI18n();
  const dispatch = useStoreDispatch();
  return (
    <button
      type="button"
      onClick={() => {
        dispatch({ type: "toggleSettings", open: false });
        requestFind();
      }}
      className={cn(DETAILS_ROW, "flex w-full items-center gap-2 text-left text-[14px] text-ink hover:bg-raised/50")}
    >
      <Search size={16} aria-hidden="true" className="text-ink-secondary" />
      {t("room.searchChat")}
    </button>
  );
}
