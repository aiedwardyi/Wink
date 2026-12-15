import { createContext, type ReactNode } from "react";

export const ChatBranches = createContext<{
  controls: ReactNode;
  fork: (messageId: string) => void;
} | null>(null);
