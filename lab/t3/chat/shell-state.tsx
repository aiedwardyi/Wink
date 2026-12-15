import { createContext, useContext, type ReactNode } from "react";
import { createPortal as portal } from "react-dom";
import { composerNeedsTap } from "@/lib/focus-composer";
import { systemSkin } from "@/lib/skins";
import { initialState, type Action, type Bot } from "../../../src/state/store";
import avatar from "../../../public/avatars/icon-35-wink-lavender.png?inline";
import type { ThreadPicker } from "./shell-thread";

export * from "../../../src/state/store";
export * from "../../../src/lib/joined-rooms";
export * from "../../../shared/bot-avatar";
export { useLoadedJoinedRooms as useJoinedRooms } from "../../../src/lib/joined-rooms";
export const botAvatarAssetPath = () => avatar;

// Keep body portals outside T3's form and inside the same CSS scope as the trigger.
export function createPortal(children: ReactNode, parent: Element) {
  return portal(<div data-wink-picker-layer><div data-skin={systemSkin()} className="font-sans">{children}</div></div>, parent);
}

// No Wink client, event stream or write operations on the native origin.
export async function api(): Promise<never> {
  throw new Error("Unavailable in the isolated chat");
}

type ConversationState = { bot: Bot; picker?: ThreadPicker };
const Conversation = createContext<ConversationState | null>(null);

export function NativeSidebarState({ bot, picker, children }: ConversationState & { children: ReactNode }) {
  return <Conversation.Provider value={{ bot, picker }}>{children}</Conversation.Provider>;
}

export function useStoreDispatch() {
  const { bot, picker } = useContext(Conversation) ?? {};
  return (action: Action) => {
    if (action.type === "setModel" && action.botId === bot?.id) picker?.choose(action.selection);
    if (action.type === "select" && action.id === bot?.id && !composerNeedsTap()) {
      document.querySelector<HTMLElement>('#root[data-wink-inner] [data-testid="composer-editor"]')?.focus({ preventScroll: true });
    }
  };
}

export function useStore() {
  const { bot, picker } = useContext(Conversation) ?? {};
  const dispatch = useStoreDispatch();
  if (!bot) throw new Error("Missing native conversation");
  const state = {
    ...initialState, bots: [bot], selectedId: bot.id, hydrated: true,
    instances: picker ? [picker.instance] : [], config: { features: { modelDial: true } },
  };
  return { state, dispatch, refreshInstances: picker?.refresh };
}
