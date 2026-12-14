import { createContext, useContext, type ReactNode } from "react";
import { composerNeedsTap } from "@/lib/focus-composer";
import { initialState, type Action, type Bot } from "../../../src/state/store";
import avatar from "../../../public/avatars/icon-35-wink-lavender.png?inline";

export * from "../../../src/state/store";
export * from "../../../src/lib/joined-rooms";
export * from "../../../shared/bot-avatar";
export { useLoadedJoinedRooms as useJoinedRooms } from "../../../src/lib/joined-rooms";
export const botAvatarAssetPath = () => avatar;

// No Wink client, event stream or write operations on the native origin.
export async function api(): Promise<never> {
  throw new Error("Unavailable in the isolated chat");
}

const Conversation = createContext<Bot | null>(null);

export function NativeSidebarState({ bot, children }: { bot: Bot; children: ReactNode }) {
  return <Conversation.Provider value={bot}>{children}</Conversation.Provider>;
}

export function useStoreDispatch() {
  const bot = useContext(Conversation);
  return (action: Action) => {
    if (action.type === "select" && action.id === bot?.id && !composerNeedsTap()) {
      document.querySelector<HTMLElement>('#root[data-wink-inner] [data-testid="composer-editor"]')?.focus({ preventScroll: true });
    }
  };
}

export function useStore() {
  const bot = useContext(Conversation);
  const dispatch = useStoreDispatch();
  if (!bot) throw new Error("Missing native conversation");
  return { state: { ...initialState, bots: [bot], selectedId: bot.id, hydrated: true }, dispatch };
}
