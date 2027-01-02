import { useEffect, useState } from "react";
import { Check, Clock, Lock } from "lucide-react";
import { QRCodeSVG } from "qrcode.react";

import { useI18n } from "@/lib/i18n";
import type { Bot } from "@/state/store";
import { BotAvatar } from "./Avatar";
import { PhoneAccessSettings } from "./PhoneAccessSettings";
import { PhonePairing, pairingOwner, type PairingCode } from "./PhonePairing";
import { Waiting } from "./StartSignIn";
import { StartButton } from "./StartStep";
import { startWords } from "./start-words";

type Tell = (sign?: "scan" | "expired" | "phoneIn" | "browser") => void;
type Props = { bot: Bot; kind: "phone" | "friend" | "pair"; ready: () => void; left: () => boolean; onNoRelay: () => void; tell: Tell; close: (error?: string) => void };

function Code({ bot, code, tell }: { bot: Bot; code: PairingCode; tell: Tell }) {
  const { locale, t } = useI18n();
  const words = startWords(locale).code;
  const { url, digits, page, left, time, paired, problem, busy, renew, cancel } = code;
  const over = Boolean(url) && left <= 0;
  const now = paired ? "phoneIn" : !url ? undefined : over ? "expired" : "scan";
  useEffect(() => tell(now), [now]);
  if (paired) return <p className="start-in"><Check size={18} strokeWidth={2.4} aria-hidden />{words.isIn}</p>;
  return (
    <>
      {url && (
        <div className="start-pass" data-over={over || undefined}>
          <div className="start-qr" role="img" aria-label={t("settings.phoneAccess.qrLabel")}>
            {over ? <Clock size={54} strokeWidth={1.4} aria-hidden /> : <><QRCodeSVG value={url} size={185} level="Q" bgColor="#fff" fgColor="#10163a" /><BotAvatar bot={bot} size={32} /></>}
          </div>
          <div className="start-cred">
            {over ? <strong>{words.nobody}</strong> : <>
              <span>{words.digits}</span>
              <b data-pairing-code>{digits}</b>
              <span data-pairing-address>{page}</span>
              <p><Lock size={14} aria-hidden />{words.once}</p>
            </>}
            <p data-low={left <= 60_000 || undefined}><Clock size={15} aria-hidden /><b>{time}</b>{words.left}</p>
          </div>
        </div>
      )}
      {problem && <p role="alert" className="start-no">{problem}</p>}
      <div className="start-btns">
        {(over || problem && !url) && <StartButton busy={busy} onClick={renew}>{words.fresh}</StartButton>}
        <StartButton quiet busy={busy && Boolean(url)} onClick={cancel}>{words.cancel}</StartButton>
      </div>
    </>
  );
}

export default function StartAccess({ bot, kind, close, ready, left, onNoRelay, tell }: Props) {
  const { locale, t } = useI18n();
  const [owner] = useState(pairingOwner);
  if (kind !== "pair") return <PhoneAccessSettings onNoRelay={onNoRelay} starter={{ close, ready, left, waiting: (openAgain) => (
    <Waiting hear={(waits) => tell(waits ? "browser" : undefined)}>
      <StartButton onClick={openAgain}>{t("engines.openAgain")}</StartButton>
      <StartButton quiet onClick={() => close()}>{startWords(locale).code.cancel}</StartButton>
    </Waiting>
  ) }} />;
  return <PhonePairing owner={owner} bot={bot.id} onPaired={() => {}} onClose={() => { tell(); close(); }} show={(code) => <Code bot={bot} code={code} tell={tell} />} />;
}
