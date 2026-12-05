import { lazyView } from "@/lib/stale-build";
import { Fold } from "./Fold";
import { LazyView } from "./LazyView";

const InstallTiles = lazyView(() => import("./InstallTiles"));

/** The install clips, open while an engine installs. Closed, nothing loads. */
export function InstallTilesFold({ open }: { open: boolean }) {
  return <Fold open={open} soft keep><LazyView><InstallTiles /></LazyView></Fold>;
}
