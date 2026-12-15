// People in a group: the chat's join lines and names.
import { useI18n } from "@/lib/i18n";
import { useSkin } from "@/lib/skins";

import { InitialsAvatar, profileInitials } from "./Avatar";

export function RoomJoinLine({ name }: { name: string }) {
  const { t } = useI18n();
  return <div data-room-join className="py-2 text-center text-[12px] text-ink-secondary">{t("room.joined", { name })}</div>;
}

export function RoomSpeaker({ name }: { name: string }) {
  return <span data-room-speaker className="orbit-message-speaker block! m-0! text-[11px] font-medium text-ink-secondary">{name}</span>;
}

export function RoomWindow({ name }: { name: string }) {
  return useSkin() === "multiplexer" ? <div aria-hidden="true" className="term-status" data-term-window={name} /> : null;
}

/** A teammate's name over their lines, the way a bot's name sits over its own. */
export function PersonLabel({ name }: { name: string }) {
  return (
    <div className="mt-1 flex items-center gap-1.5 pl-0.5">
      <InitialsAvatar initials={profileInitials({ name })} size={16} />
      <RoomSpeaker name={name} />
    </div>
  );
}
