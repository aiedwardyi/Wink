import { useState } from "react";
import type { Bot } from "@/state/store";
import { BotAvatar } from "./Avatar";
import { PhoneAccessSettings } from "./PhoneAccessSettings";
import { PhonePairing, pairingOwner } from "./PhonePairing";

type Props = { bot: Bot; kind: "phone" | "friend" | "pair"; ready: () => void; onNoRelay: () => void; close: (error?: string) => void };

export default function StartAccess({ kind, bot, close, ready, onNoRelay }: Props) {
  const [owner] = useState(pairingOwner);
  if (kind !== "pair") return <PhoneAccessSettings starter={{ kind, close, ready }} onNoRelay={onNoRelay} />;
  return (
    <div className="flex items-start gap-2">
      <BotAvatar bot={bot} size={32} animated={false} />
      <div className="min-w-0">
        <div className="mb-1 text-[13px] font-medium text-ink">{bot.name}</div>
        <PhonePairing chat owner={owner} onPaired={() => {}} onClose={close} />
      </div>
    </div>
  );
}
