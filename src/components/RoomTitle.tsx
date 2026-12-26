// A room header's picture and name: one tap opens Room details, as a bot's opens Bot details.
import type { ReactNode } from "react";
import { ChevronRight, Eye } from "lucide-react";

import { SOFT_CHIP } from "@/lib/chip-style";
import { cn } from "@/lib/cn";
import { useI18n } from "@/lib/i18n";
import { openRoomDetails } from "@/lib/room-details";
import { useStoreDispatch } from "@/state/store";
import type { VisitorsHere } from "../../shared/visitors";

export function RoomTitle({ name, picture, guests, disabled = false }: { name: string; picture?: ReactNode; guests?: VisitorsHere; disabled?: boolean }) {
  const { t } = useI18n();
  const dispatch = useStoreDispatch();
  const title = <span className="min-w-0 truncate text-[15px] font-semibold text-ink">{name}</span>;
  return (
    <button
      type="button"
      data-room-title
      disabled={disabled}
      onClick={() => openRoomDetails(dispatch)}
      title={t("room.openDetails")}
      aria-label={[name, guests && t(guests.here ? "guestLink.canReadHere" : "guestLink.canRead", { count: guests.here }), t("room.openDetails")].filter(Boolean).join(", ")}
      className="-mx-1.5 flex min-w-0 items-center gap-2.5 rounded-lg px-1.5 py-0.5 pointer-coarse:-my-2.5 pointer-coarse:py-3 text-left enabled:hover:bg-raised/50"
    >
      {picture}
      {guests ? (
        <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
          {title}
          <span data-guests-read className={cn(SOFT_CHIP, "gap-1")}>
            <Eye size={11} aria-hidden="true" />
            {t("guestLink.canRead")}{guests.here > 0 && ` · ${guests.here}`}
          </span>
        </span>
      ) : title}
      {!disabled && <ChevronRight size={15} aria-hidden="true" className="-ml-1 shrink-0 text-ink-secondary" />}
    </button>
  );
}
