// People in a group: the chat's join lines and names.
import { SOFT_CHIP } from "@/lib/chip-style";
import { useI18n } from "@/lib/i18n";
import { isVisitor, visitorName } from "../../shared/visitors";

import { InitialsAvatar, profileInitials } from "./Avatar";

export function RoomJoinLine({ name }: { name: string }) {
  const { t } = useI18n();
  return <div data-room-join className="py-2 text-center text-[12px] text-ink-secondary">{t("room.joined", { name })}</div>;
}

/** A teammate's or a guest's name over their lines, the way a bot's name sits over its own. */
export function PersonLabel({ author, name = visitorName(author) }: { author: { kind: string; id: string; name: string }; name?: string }) {
  const { t } = useI18n();
  return (
    <div className="mt-1 flex items-center gap-1.5 pl-0.5">
      <InitialsAvatar initials={profileInitials({ name })} size={16} />
      <span data-room-speaker className="text-[11px] font-medium text-ink-secondary">{name}</span>
      {isVisitor(author) && <span data-guest-tag className={SOFT_CHIP}>{t("guestLink.tag")}</span>}
    </div>
  );
}
