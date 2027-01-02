import { createContext, useContext } from "react";
import { visitorPageFile, type VisitorFile } from "../../shared/visitors";

export interface PageTab {
  id: string;
  name: string;
  site?: { href: string; line: string };
}

export const Pages = createContext<(page: PageTab) => void>(() => {});
export const PageLine = createContext("");

export function usePage(file: VisitorFile) {
  const open = useContext(Pages);
  return visitorPageFile(file) ? () => open(file) : undefined;
}
