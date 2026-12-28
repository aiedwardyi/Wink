// A room header's picture and name: one tap opens Room details, as a bot's opens Bot details.
import type { ReactNode } from "react";
import { ChevronRight, Eye } from "lucide-react";

import { SOFT_CHIP } from "@/lib/chip-style";
import { cn } from "@/lib/cn";
import { useI18n } from "@/lib/i18n";
import { openRoomDetails } from "@/lib/room-details";
import { openGuestLink } from "@/lib/show-pane";
import { useStoreDispatch } from "@/state/store";
import type { VisitorsHere } from "../../shared/visitors";

export function RoomTitle({ threadId, name, picture, guests, disabled = false }: { threadId: string; name: string; picture?: ReactNode; guests?: VisitorsHere; disabled?: boolean }) {
  const { t } = useI18n();
  const dispatch = useStoreDispatch();
  return (
    <div data-room-title className={cn("relative -mx-1.5 flex min-w-0 items-center gap-2.5 rounded-lg px-1.5 py-0.5 pointer-coarse:-my-2.5 pointer-coarse:py-3", !disabled && "hover:bg-raised/50 has-[>button:active]:scale-97")}>
      <button type="button" data-row-button="" disabled={disabled} onClick={() => openRoomDetails(dispatch)} title={t("room.openDetails")} aria-label={`${name}, ${t("room.openDetails")}`} className="absolute inset-0 rounded-lg" />
      {picture}
      <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
        <span className="min-w-0 truncate text-[15px] font-semibold text-ink">{name}</span>
        {guests && (
          <button
            type="button"
            data-guests-read
            disabled={disabled}
            onClick={() => {
              dispatch({ type: "toggleSettings", open: false });
              openGuestLink(threadId);
            }}
            title={t("guestLink.title")}
            aria-label={t(guests.here ? "guestLink.canReadHere" : "guestLink.canRead", { count: guests.here })}
            className={cn(SOFT_CHIP, "relative gap-1 enabled:hover:bg-accent/25 pointer-coarse:after:absolute pointer-coarse:after:-inset-x-2 pointer-coarse:after:-top-1 pointer-coarse:after:-bottom-3")}
          >
            <Eye size={11} aria-hidden="true" />
            {t("guestLink.canRead")}{guests.here > 0 && ` · ${guests.here}`}
          </button>
        )}
      </span>
      {!disabled && <ChevronRight size={15} aria-hidden="true" className="-ml-1 shrink-0 text-ink-secondary" />}
    </div>
  );
}
