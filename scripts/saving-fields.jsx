import { useState } from "react";
import { createRoot } from "react-dom/client";
import { AskUserRecord } from "@/components/AskUserRecord";
import { ProfileFields } from "@/components/ProfileFields";
import { RoomOwnName } from "@/components/RoomOwnName";
import { RenameTitle } from "@/components/RenameTitle";
import { SignInRow } from "@/components/AccountConnections";
import { GroupWizard } from "@/components/GroupWizard";
import { GroupView } from "@/components/GroupView";
import { HostGuestLink } from "@/components/GuestLink";
import { RoomDetailsPanel } from "@/components/RoomDetailsPanel";
import { BotAlarms } from "@/components/BotAlarms";
import { CreateBotSheet } from "@/components/CreateBotSheet";
import { DeviceSwitcher } from "@/components/DeviceSwitcher";
import { EditDialog } from "@/components/FoldersDialogs";
import { VoiceSettings } from "@/components/VoiceSettings";
import { Composer as GuestComposer } from "@/guest/Composer";
import { Composer } from "@/components/Composer";
import { FolderFix } from "@/components/FolderFix";
import { RoomFolderRow } from "@/components/RoomDetailsRows";
import { SettingsPanel } from "@/components/SettingsPanel";
import { EditableAccountName } from "@/components/UsageAccounts";
import { botDraftId, saveLate, storedDraft, useReplyDraft } from "@/lib/drafts";
import { I18nProvider } from "@/lib/i18n";
import * as memory from "@/lib/memory-drafts";
import { StoreProvider, useStore } from "@/state/store";

const bot = {
  id: "blue", threadId: "book", name: "Blue", title: "Writer", description: "Stored", cwd: "/old",
  color: "blue", messages: [], modelSelection: { instanceId: "test", model: "ink" }, shareTerminalWithChat: false,
};
const group = { bulletin: "", setupCompletedAt: null, defaultResponder: { kind: "everyone" }, createdAt: 1, id: "club", name: "Book club", threadId: "club-chat", cwd: "/old", memberIds: [bot.id], messages: [] };
const account = { id: "a", nickname: "Reader", name: "Reader" };
const draftId = botDraftId(bot.id, bot.threadId);
const messages = Array.from({ length: 450 }, (_, i) => ({ id: "row" + i, kind: "text", role: "user", at: i, text: "Line " + i }));
const page = sessionStorage.getItem("short") ? messages.slice(-200) : messages;

window.EventSource = class {
  constructor() {
    queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c1" }), lastEventId: "" }));
  }
  close() {}
};
const writes = [];
window.posts = [];
window.fetch = async (url, init = {}) => {
  if (url === "/api/rooms/club/guest-link" && init.method === "GET") return Response.json({ on: false, name: "group", guests: [] });
  if (url === "/api/accounts/test/sign-in") return Response.json({ inputGeneration: "example" });
  if (url === "/api/config" && init.method !== "PUT") return Response.json({ tts: { provider: "elevenlabs" } });
  if (url.startsWith("/api/devices") && !init.method) return Response.json({ devices: ["Desk", "Home"].map((name) => ({ name, deviceId: name, host: name + ".example.com", current: name === "Desk", offline: false })) });
  if (url.startsWith("/api/bots?")) return Response.json({ bots: [bot], groups: [group], instances: [], engines: [], routines: [], computerControl: {} });
  if (["/api/config", "/api/groups", "/api/groups/club/setup", "/api/accounts/test/sign-in/code", "/api/rooms/club/guest-link", "/api/bots", "/api/bots/blue/folders/rename", "/api/devices/name", "/api/credentials", "/api/routines", "/api/bots/blue", "/api/groups/club", "/api/accounts/a/name", "/api/bots/blue/memory", "/api/bots/blue/messages"].includes(url) && init.method && init.method !== "GET") {
    const reply = Promise.withResolvers();
    writes.push({ url, body: JSON.parse(init.body), offline: () => reply.reject(new TypeError("Failed to fetch")), answer: (body, status = 200) => reply.resolve(Response.json(body, { status })) });
    return reply.promise;
  }
  return Response.json({});
};

function Box() {
  const reply = useReplyDraft(bot.threadId, draftId, page);
  return <>
    <button id="quote" onClick={() => reply.selectReply(messages[Number(sessionStorage.target ?? 19)])}>Reply</button>
    <Composer bot={{ ...bot, messages: page }} replyTo={reply.replyTo} onClearReply={reply.clearReply}
      onConsumeReply={reply.consumeReply} onRestoreReply={reply.restoreReply} />
  </>;
}

const instance = { instanceId: "test", displayName: "Example", driverKind: "claudeAgent", loginState: "pending", snapshot: { state: "available" } };

function Field() {
  const { state, dispatch } = useStore();
  const [view, show] = useState("");
  Object.assign(window, { show, state });
  const current = state.bots.find((row) => row.id === bot.id);
  if (!current) return null;
  const club = state.groups.find((row) => row.id === group.id);
  switch (view) {
    case "box": return <Box />;
    case "profile": return <ProfileFields />;
    case "ownName": return <RoomOwnName name="Reader" compact />;
    case "title": return <RenameTitle botId={current.id} value={current.name} onCommit={(name) => dispatch({ type: "updateBot", botId: current.id, patch: { name } })} />;
    case "groupBox":
    case "redraw": return <Composer group={{ ...group, messages: view === "groupBox" ? [] : page }} />;
    case "group": return <RoomDetailsPanel group={club} />;
    case "setup": return <GroupView group={club} />;
    case "login": return <SignInRow instance={instance} />;
    case "newGroup": return <GroupWizard onClose={() => show("")} />;
    case "link": return <HostGuestLink group={{ ...group, hosted: { roomId: "club" } }} />;
    case "newBot": return <CreateBotSheet required={false} onCreated={() => show("")} />;
    case "alarm": return <BotAlarms botId="blue" routines={[]} onDelete={() => {}} onCreate={(body) => fetch("/api/routines", { method: "POST", body: JSON.stringify(body) })} />;
    case "devices": return <DeviceSwitcher labeled />;
    case "voice": return <VoiceSettings bot={bot} onPatch={() => {}} />;
    case "guest": return <GuestComposer room={{ send: (text) => window.posts.push(text) }} link={{ id: "invite" }} />;
    case "rename": return <EditDialog edit={{ kind: "rename", path: sessionStorage.currentPath ?? "old.txt", dir: false }} botId={bot.id} botName={bot.name} names={() => []} onDone={() => show("")} onCancel={() => show("")} />;
    case "account": return <EditableAccountName account={account} revision={1} editable />;
    case "room": return <RoomFolderRow group={group} />;
    case "details": return <SettingsPanel bot={current} />;
    case "repair": return <FolderFix folder="/old" botId={bot.id} onRetry={() => {}} />;
    case "question": return <AskUserRecord message={window.rows[0]} transcript={window.rows} onPick={window.pick} />;
    default: return null;
  }
}

Object.assign(window, { writes, memory, saved: () => storedDraft(draftId), saveLate });
createRoot(document.getElementById("app")).render(<I18nProvider><StoreProvider><Field /></StoreProvider></I18nProvider>);
