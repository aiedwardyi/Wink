import { useCallback, useEffect, useRef, useState } from "react";
import { QRCodeSVG } from "qrcode.react";
import { Check, Copy } from "lucide-react";

import { useI18n } from "@/lib/i18n";
import { api } from "@/state/store";
import { trackFeature } from "@/lib/usage-stats";
import { cn } from "@/lib/cn";
import { ROW_BUTTON } from "./SettingsPrimitives";

interface Pairing {
  id: string;
  url: string;
  code: string;
  expiresAt: number;
}

interface DevicesBody {
  phones: { id: string; name: string }[];
  paired?: { id: string; phone: { id: string; name: string } } | null;
}

const PAIRING_POLL_MS = 2_000;
const button = "rounded-lg bg-control px-3 py-2 text-[13px] text-ink hover:bg-raised-hover disabled:cursor-not-allowed disabled:opacity-50";

function countdown(ms: number): string {
  const seconds = Math.ceil(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/** A 6-digit code and QR for a phone without Google. Makes its first code on mount. */
export function PhonePairing({ request = api, onPaired, onClose }: { request?: typeof api; onPaired: () => void; onClose: () => void }) {
  const { t } = useI18n();
  const [pairing, setPairing] = useState<Pairing | null>(null);
  const [paired, setPaired] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [cancelFailed, setCancelFailed] = useState(false);
  const [copied, setCopied] = useState(false);
  const qrRef = useRef<HTMLDivElement>(null);
  const live = useRef(true);
  const knownRef = useRef<Set<string>>(new Set());
  const pairingRef = useRef<Pairing | null>(null);
  const queue = useRef<Promise<void>>(Promise.resolve());
  // Mint and cancel run one at a time, so a cancel always names the code on screen.
  const serial = useCallback((task: () => Promise<void>) => (queue.current = queue.current.then(task)), []);
  const loadDevices = useCallback((): Promise<DevicesBody> => request("/api/phone/devices"), [request]);

  const make = useCallback(() => serial(async () => {
    if (!live.current) return;
    setBusy(true);
    setError(false);
    try {
      knownRef.current = new Set((await loadDevices()).phones.map((phone) => phone.id));
      const body: Pairing = await request("/api/phone/pairing", { method: "POST" });
      if (!live.current) return;
      setPaired(null);
      setCancelFailed(false);
      setNow(Date.now());
      pairingRef.current = body;
      setPairing(body);
    } catch {
      if (live.current) setError(true);
    } finally {
      if (live.current) setBusy(false);
    }
  }), [serial, loadDevices, request]);

  useEffect(() => {
    live.current = true;
    void make();
    return () => {
      live.current = false;
    };
  }, [make]);

  // While a code is up: tick its countdown and notice the phone that used this code.
  useEffect(() => {
    if (!pairing) return;
    const tick = window.setInterval(() => setNow(Date.now()), 1_000);
    const poll = window.setInterval(() => {
      void loadDevices()
        .then(({ phones, paired: receipt }) => {
          if (!live.current) return;
          const added = phones.some((phone) => !knownRef.current.has(phone.id));
          if (added) knownRef.current = new Set(phones.map((phone) => phone.id));
          if (receipt && receipt.id === pairing.id && phones.some((phone) => phone.id === receipt.phone.id)) {
            pairingRef.current = null;
            setPairing(null);
            trackFeature("phone.pair");
            setPaired(receipt.phone.name);
            onPaired();
          } else if (added) {
            onPaired();
          }
        })
        .catch(() => {});
    }, PAIRING_POLL_MS);
    return () => {
      window.clearInterval(tick);
      window.clearInterval(poll);
    };
  }, [pairing, loadDevices, onPaired]);

  useEffect(() => {
    if (pairing) qrRef.current?.scrollIntoView({ block: "nearest" });
  }, [pairing]);

  // A shared code stays redeemable until the PC confirms it closed, so only that closes the dialog.
  const cancel = () => {
    setCancelling(true);
    setCancelFailed(false);
    return serial(async () => {
      const current = pairingRef.current;
      if (current) {
        try {
          await request("/api/phone/pairing", { method: "DELETE", body: JSON.stringify({ id: current.id }) });
        } catch {
          if (live.current) {
            setCancelFailed(true);
            setCancelling(false);
          }
          return;
        }
      }
      // The fold keeps this mounted while it closes; a poll already in flight must not report a pair.
      live.current = false;
      pairingRef.current = null;
      setPairing(null);
      onClose();
    });
  };
  const left = pairing ? Math.max(0, pairing.expiresAt - now) : 0;
  const page = pairing ? new URL("pair", new URL(pairing.url).origin + "/") : null;
  const copyPage = async () => {
    try {
      await navigator.clipboard.writeText(page!.href);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1200);
    } catch {}
  };

  return (
    <div data-phone-pairing ref={qrRef} className="flex flex-col items-center rounded-xl bg-inset px-4 py-4 text-center">
      {paired ? (
        <p className="text-[12.5px] text-success">{t("settings.phoneAccess.paired", { name: paired })}</p>
      ) : error ? (
        <p role="alert" className="text-[12.5px] text-danger">{t("settings.phoneAccess.pairError")}</p>
      ) : pairing && left > 0 ? (
        <>
          <div className="rounded-2xl bg-white p-3" aria-label={t("settings.phoneAccess.qrLabel")}>
            <QRCodeSVG value={pairing.url} size={168} level="M" bgColor="#ffffff" fgColor="#111111" />
          </div>
          <div data-pairing-code className="mt-3 font-mono text-[22px] tracking-[0.25em] text-ink">
            {pairing.code}
          </div>
          <p className="mt-1 text-[12px] leading-relaxed text-ink-secondary">{t("settings.phoneAccess.scan")}</p>
          <div className="mt-1.5 flex max-w-full min-w-0 items-center gap-2">
            <span data-pairing-address title={page!.href} className="min-w-0 truncate text-[12px] text-ink">{page!.host}{page!.pathname}</span>
            <button type="button" onClick={() => void copyPage()} className={cn(ROW_BUTTON, "gap-1.5")}>
              {copied ? <Check size={13} className="text-success" /> : <Copy size={13} />}
              {copied ? t("settings.phoneLink.copied") : t("settings.phoneLink.copy")}
            </button>
          </div>
          <p className="mt-1 text-[11.5px] text-ink-secondary">{t("settings.phoneAccess.expiresIn", { time: countdown(left) })}</p>
        </>
      ) : pairing ? (
        <p className="text-[13px] text-ink-secondary">{t("settings.phoneAccess.expired")}</p>
      ) : null}
      {cancelFailed && <p role="alert" className="mt-2 text-[12.5px] text-danger">{t("settings.phoneAccess.cancelError")}</p>}
      <div className="mt-3 flex gap-2">
        {(error || (pairing && left <= 0) || paired) && (
          <button type="button" disabled={busy} onClick={() => void make()} className={button}>
            {t("settings.phoneAccess.newCode")}
          </button>
        )}
        <button type="button" disabled={cancelling} onClick={() => void cancel()} className={button}>
          {t("settings.phoneAccess.cancel")}
        </button>
      </div>
    </div>
  );
}
