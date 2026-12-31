import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { QRCodeSVG } from "qrcode.react";
import { Check, Copy } from "lucide-react";

import { useI18n } from "@/lib/i18n";
import { steadyNow } from "../../shared/steady-time";
import { api } from "@/state/store";
import { trackFeature } from "@/lib/usage-stats";
import { cn } from "@/lib/cn";
import { ROW_BUTTON } from "./SettingsPrimitives";

interface Pairing {
  id: string;
  url: string;
  code: string;
  expiresAt: number;
  remainingMs?: number;
}

interface DevicesBody {
  phones: { id: string; name: string }[];
  paired?: { id: string; phone: { id: string; name: string } } | null;
}

/** What a look of its own gets of the code. */
export interface PairingCode {
  url?: string;
  digits?: string;
  /** Where the digits are typed. */
  page?: string;
  left: number;
  time: string;
  paired: boolean;
  problem?: string;
  busy: boolean;
  renew: () => void;
  cancel: () => void;
}

const PAIRING_POLL_MS = 2_000;
const button = "rounded-lg bg-control px-3 py-2 text-[13px] text-ink hover:bg-raised-hover disabled:cursor-not-allowed disabled:opacity-50";

type Queue = <T>(task: () => Promise<T>) => Promise<T>;

function queue(): Queue {
  let tail = Promise.resolve();
  return (task) => {
    const run = tail.then(task);
    tail = run.then(() => {}, () => {});
    return run;
  };
}

/** One opening of the panel. Only the newest unended opening may change what the panel shows or close it. */
export interface PairingOpening {
  readonly current: boolean;
  readonly signal: AbortSignal;
  end(): void;
  /** This opening's mints and cancels, one at a time, so a cancel always names the code on screen. */
  serial: Queue;
  /** Shared by every opening: the PC keeps only its last minted code, so mints land in order. */
  mint: Queue;
}

/** Owns the openings of every panel mounted under it, wherever the folds above remount it. */
export interface PairingOwner {
  claim(): PairingOpening;
}

export function pairingOwner(): PairingOwner {
  let latest: PairingOpening | null = null;
  const mint = queue();
  return {
    claim() {
      const abort = new AbortController();
      const opening: PairingOpening = {
        get current() {
          return latest === opening && !abort.signal.aborted;
        },
        signal: abort.signal,
        end: () => abort.abort(),
        serial: queue(),
        mint,
      };
      latest = opening;
      return opening;
    },
  };
}

function countdown(ms: number): string {
  const seconds = Math.ceil(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/** A 6-digit code and QR for a phone without Google. Each mount is a new opening under `owner` and makes its first code. */
export function PhonePairing({ owner, bot, request = api, onPaired, onClose, show }: { owner: PairingOwner; bot: string | null; request?: typeof api; onPaired: () => void; onClose: () => void; show?: (code: PairingCode) => ReactNode }) {
  const { t } = useI18n();
  const [pairing, setPairing] = useState<Pairing | null>(null);
  const [paired, setPaired] = useState<string | null>(null);
  const [now, setNow] = useState(steadyNow);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [cancelFailed, setCancelFailed] = useState(false);
  const [copied, setCopied] = useState(false);
  const qrRef = useRef<HTMLDivElement>(null);
  const opening = useRef<PairingOpening | null>(null);
  const knownRef = useRef<Set<string>>(new Set());
  const pairingRef = useRef<Pairing | null>(null);
  const loadDevices = useCallback((signal: AbortSignal): Promise<DevicesBody> => request("/api/phone/devices", { signal }), [request]);
  const close = useCallback((id: string) => request("/api/phone/pairing", { method: "DELETE", body: JSON.stringify({ id }) }), [request]);

  const make = useCallback((mine: PairingOpening) => mine.serial(async () => {
    if (!mine.current) return;
    setBusy(true);
    setError(false);
    try {
      const known = new Set((await loadDevices(mine.signal)).phones.map((phone) => phone.id));
      const body = await mine.mint(async () => {
        if (!mine.current) return null;
        const minted: Pairing = await request("/api/phone/pairing", { method: "POST", body: bot && JSON.stringify({ bot }) });
        if (mine.current) return minted.remainingMs === undefined ? minted : { ...minted, expiresAt: steadyNow() + minted.remainingMs };
        // Nobody will see this code: close it before a newer opening mints.
        await close(minted.id).catch(() => {});
        return null;
      });
      if (!body) return;
      knownRef.current = known;
      setPaired(null);
      setCancelFailed(false);
      setNow(steadyNow());
      pairingRef.current = body;
      setPairing(body);
    } catch {
      if (mine.current) setError(true);
    } finally {
      if (mine.current) setBusy(false);
    }
  }), [loadDevices, request, close, bot]);

  useEffect(() => {
    const mine = owner.claim();
    opening.current = mine;
    void make(mine);
    return () => mine.end();
  }, [owner, make]);

  // While a code is up: tick its countdown and notice the phone that used this code.
  useEffect(() => {
    const mine = opening.current;
    if (!pairing || !mine) return;
    const tick = window.setInterval(() => setNow(steadyNow()), 1_000);
    const poll = window.setInterval(() => {
      void loadDevices(mine.signal)
        .then(({ phones, paired: receipt }) => {
          if (!mine.current) return;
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
  const cancel = (mine: PairingOpening) => {
    setCancelling(true);
    setCancelFailed(false);
    return mine.serial(async () => {
      const shown = pairingRef.current;
      if (shown) {
        try {
          await close(shown.id);
        } catch {
          if (mine.current) {
            setCancelFailed(true);
            setCancelling(false);
          }
          return;
        }
      }
      if (!mine.current) return;
      // The fold keeps this mounted while it closes; a poll already in flight must not report a pair.
      mine.end();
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

  if (show) return <div data-phone-pairing ref={qrRef}>{show({
    url: pairing?.url, digits: pairing?.code, page: page ? page.host + page.pathname : undefined, left, time: countdown(left), paired: Boolean(paired),
    problem: error ? t("settings.phoneAccess.pairError") : cancelFailed ? t("settings.phoneAccess.cancelError") : undefined, busy: busy || cancelling,
    renew: () => void make(opening.current!), cancel: () => void cancel(opening.current!),
  })}</div>;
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
          <button type="button" disabled={busy || cancelling} onClick={() => void make(opening.current!)} className={button}>
            {t("settings.phoneAccess.newCode")}
          </button>
        )}
        <button type="button" disabled={cancelling} onClick={() => void cancel(opening.current!)} className={button}>
          {t("settings.phoneAccess.cancel")}
        </button>
      </div>
    </div>
  );
}
