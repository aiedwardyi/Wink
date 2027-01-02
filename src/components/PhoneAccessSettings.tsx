import { Fragment, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { ChevronDown, Globe, Smartphone, Tablet } from "lucide-react";
import { QRCodeSVG } from "qrcode.react";

import { localeTag, useI18n, type MessageKey } from "@/lib/i18n";
import { FRONT_DOOR } from "@/lib/devices-setup";
import { googleSignInError } from "@/lib/google-signin-error";
import { revealOnOpen } from "@/lib/reveal-on-open";
import { cn } from "@/lib/cn";
import { useSavedField } from "@/lib/saved-field";
import { needsGoogleSignIn, phoneAccessSignInAccount, type GoogleAccountStatus } from "@/lib/phone-access-sign-in";
import { serverWords } from "@/lib/server-error-text";
import { isDriveFull } from "@/lib/error-text";
import { DriveFull } from "./DriveFull";
import { api } from "@/state/store";
import { AddDevice, ReachCard } from "./AddDevice";
import { ConfirmDialog } from "./ConfirmDialog";
import { DevicePicture } from "./DevicePicture";
import { DeviceRow, DevicesSection, PendingRow, ROW_ICON, RowButton, YourDevices } from "./DeviceRows";
import { ErrorDetails } from "./ErrorDetails";
import { Fold } from "./Fold";
import { RoomCode } from "./RoomCode";
import { ROW_BUTTON } from "./SettingsPrimitives";
import { trackFeature, trackSetting } from "@/lib/usage-stats";

type RelayState = "off" | "enrolling" | "certifying" | "connected" | "reconnecting" | "rejected" | "cert-error";
type RelayProblem = "superseded" | "revoked" | "ticket-expired" | "unknown-certificate";

export interface RelayStatus {
  /** False when ORBIT_RELAY=0; absent from a PC that takes no setup codes. */
  available?: boolean;
  configured: boolean;
  /** The configured relay base domain. */
  base?: string | null;
  enabled: boolean;
  state: RelayState;
  host: string | null;
  relayRttMs: number | null;
  certNotAfter: number | null;
  lastError: string | null;
  nextRetryAt: number | null;
  problem: RelayProblem | null;
  /** No relay saved, but this PC can join the team relay with its Google sign-in. */
  joinable?: boolean;
}

interface Phone {
  id: string;
  name: string;
  createdAt: number;
  lastSeenAt: number;
  /** Signed in over Tailscale, which works with this switch off. */
  tailnet?: true;
}

function signIns(phones: Phone[], now: number) {
  const sorted = [...phones].sort((a, b) => b.lastSeenAt - a.lastSeenAt);
  const cutoff = now - 7 * 86_400_000;
  const firstOlder = sorted.findIndex((phone) => phone.lastSeenAt < cutoff);
  return firstOlder < 0 ? { recent: sorted, older: [] } : { recent: sorted.slice(0, firstOlder), older: sorted.slice(firstOlder) };
}

function OlderSignIns({ phones, row }: { phones: Phone[]; row: (phone: Phone) => ReactNode }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  return (
    <>
      <RowButton open={open} controls="older-sign-ins" onPress={() => setOpen(!open)}
        icon={<ChevronDown aria-hidden="true" className={cn(ROW_ICON, "transition-transform motion-reduce:transition-none", !open && "-rotate-90")} />}>
        {t(open ? "settings.devices.hideOlder" : "settings.devices.showOlder", { count: phones.length })}
      </RowButton>
      <Fold open={open} id="older-sign-ins" soft keep>{open && <div className="border-t border-hairline/70">{phones.map(row)}</div>}</Fold>
    </>
  );
}

const STATUS_POLL_MS = 3_000;

const PROBLEM = {
  superseded: "settings.phoneAccess.problem.superseded",
  revoked: "settings.phoneAccess.problem.revoked",
  "ticket-expired": "settings.phoneAccess.problem.ticketExpired",
  "unknown-certificate": "settings.phoneAccess.problem.unknownCertificate",
} satisfies Record<RelayProblem, MessageKey>;

// What the PC answers a refused setup code with. Any other error is the PC's own words.
const REFUSED = new Map<string, MessageKey>([
  ["invite-used", "settings.phoneAccess.setup.used"],
  ["invite-expired", "settings.phoneAccess.setup.expired"],
  ["enroll-failed", "settings.phoneAccess.setup.failed"],
]);

const cnSwitch = (on: boolean) =>
  `relative h-7 w-[52px] shrink-0 rounded-full transition-colors disabled:opacity-50 ${on ? "bg-accent" : "bg-control"}`;
const cnKnob = (on: boolean) =>
  `absolute top-[3px] h-[22px] w-[22px] rounded-full bg-white transition-all ${on ? "left-[27px]" : "left-[3px]"}`;
const button = "rounded-lg bg-control px-3 py-2 text-[13px] text-ink hover:bg-raised-hover disabled:cursor-not-allowed disabled:opacity-50";
const input = "min-w-0 flex-1 rounded-lg border border-hairline bg-inset px-3 py-2 font-mono text-[13px] text-ink outline-none focus:border-accent";
const note = "mt-2 break-words text-[12px] leading-relaxed text-ink-secondary";

// The dashboard lists only PCs on its own relay base.
const onFrontDoor = (relay: RelayStatus | null) => (relay?.host ? relay.host.endsWith(`.${FRONT_DOOR}`) : !relay?.base || relay.base === FRONT_DOOR);
// PUT answers 200 enabled for a PC with no ticket (enrolling) or a dead one (rejected): that PC is not on.
const live = (relay: RelayStatus) => relay.enabled && !relay.problem && ["connected", "certifying", "reconnecting"].includes(relay.state);
// The sign-in page names a device by what it runs on, so any other name is a browser on a computer.
const phoneKind = (name: string) => /ipad|tablet/i.test(name) ? "tablet" : /phone|android/i.test(name) ? "phone" : "browser";
const phoneIcon = { tablet: Tablet, phone: Smartphone, browser: Globe };
type Saved = { status: RelayStatus | null; google: GoogleAccountStatus | null; phones: Phone[] | null };
const KEY = "omb-phone-relay";
let last: Saved | null = null;
let pending: Promise<unknown> | null = null;
// a list asked for before the newest one shown, or before a removal, is old when it lands
const phoneReads = { asked: 0, shown: 0 };

/** The signed-in phones, or null for a list that landed late. */
function readPhones(request: typeof api): Promise<Phone[] | null> {
  const turn = ++phoneReads.asked;
  return request("/api/phone/devices").then((body: { phones: Phone[] }) => {
    if (turn <= phoneReads.shown) return null;
    phoneReads.shown = turn;
    return body.phones;
  });
}

function saved(): Saved {
  if (last) return last;
  last = { status: null, google: null, phones: null };
  try {
    const body = JSON.parse(localStorage.getItem(KEY) ?? "null");
    if (typeof body?.status?.enabled === "boolean") last = { status: body.status, google: body.google ?? null, phones: Array.isArray(body.phones) ? body.phones : null };
  } catch {
    /* A fresh fetch fills it in. */
  }
  return last;
}

function keep(next: Partial<Saved>) {
  last = { ...saved(), ...next };
  try {
    localStorage.setItem(KEY, JSON.stringify(last));
  } catch {
    /* It still paints from memory this session. */
  }
}

/** This PC's relay, Google state and signed-in phones, fetched at idle so Devices paints them on its first open. */
export function warmRelay(): Promise<unknown> {
  pending ??= Promise.all([
    api("/api/phone-relay/status").then((status: RelayStatus) => keep({ status }), () => {}),
    api("/api/google-account").then((google: GoogleAccountStatus) => keep({ google }), () => {}),
    readPhones(api).then((phones) => { if (phones) keep({ phones }); }, () => {}),
  ]).finally(() => { pending = null; });
  return pending;
}

/** Tests only: forget the last state. */
export function resetRelay(): void {
  last = null;
  pending = null;
}

function MobileGoogle({ name, site, qr, code, copy, copied }: {
  name: string;
  site: string;
  qr: ReactNode;
  code: string | null;
  copy: () => void;
  copied: boolean;
}) {
  const { t } = useI18n();
  const [showQr, setShowQr] = useState(false);
  const [find, setFind] = useState(false);
  return (
    <DeviceRow name={t("settings.devices.addGoogle")} sub={t("settings.devices.addGoogleHelp", { name, site })}>
      <div className="mt-[9px] flex flex-wrap gap-[7px]">
        <button type="button" className={cn(ROW_BUTTON, "device-action flex-auto")} aria-expanded={showQr} aria-controls="device-qr" onClick={() => setShowQr(!showQr)}>
          {t(showQr ? "settings.devices.hideQr" : "settings.devices.showQr")}
        </button>
        <button type="button" className={cn(ROW_BUTTON, "device-action flex-auto")} onClick={copy}>
          {t(copied ? "settings.phoneLink.copied" : "settings.devices.copyLink")}
        </button>
      </div>
      <Fold open={showQr} id="device-qr"><div className="mt-3 flex justify-center">{qr}</div></Fold>
      {code && <>
        <button type="button" className="device-disclosure text-[12px]" aria-expanded={find} aria-controls="device-find" onClick={() => setFind(!find)}>
          <span>{t("settings.devices.findByCode", { name })}</span>
          <ChevronDown size={13} aria-hidden="true" className="shrink-0" />
        </button>
        <Fold open={find} id="device-find">
          <div data-open-code="">
            <span className="usage-email" style={{ whiteSpace: "normal" }}>{t("settings.devices.findByCodeHelp", { name, site })}</span>
            <RoomCode code={code} short={code} label="" hint="" />
          </div>
        </Fold>
      </>}
    </DeviceRow>
  );
}

type PhoneAccessProps = {
  /** `waiting` stands while Google's login is open: a closed browser tells nothing. */
  starter?: { ready: () => void; left: () => boolean; close: (error?: string) => void; waiting: (openAgain: () => void) => ReactNode };
  request?: typeof api;
  refresh?: number;
  onPairable?: (ready: boolean) => void;
  onNoRelay: () => void;
  onSignIn?: (open: (() => void) | null) => void;
  onOpenCode?: (code: string | null) => void;
  onPc?: string | null;
  mobilePc?: { name: string; pc: string };
  codeRow?: ReactNode;
  pcs?: ReactNode;
};

/** Only this PC can change relay settings. A phone waits for fresh access before showing any saved details. */
export function PhoneAccessSettings({ request = api, refresh = 0, onPairable, onNoRelay, onSignIn, onOpenCode, onPc = null, mobilePc, codeRow, pcs, starter }: PhoneAccessProps) {
  const { t, locale } = useI18n();
  const mac = window.ogb?.platform === "darwin";
  const unavailableKey = mac ? "settings.devices.reachUnavailableMac" : "settings.devices.reachUnavailable";
  const reach = t(mac ? "settings.devices.reachMac" : "settings.devices.reach");
  const mobile = mobilePc !== undefined;
  const [status, setStatus] = useState<RelayStatus | null>(() => mobile || starter ? null : saved().status);
  const [refused, setRefused] = useState<"denied" | "error" | null>(null);
  const [google, setGoogle] = useState<GoogleAccountStatus | null>(() => mobile || starter ? null : saved().google);
  const [phones, setPhones] = useState<Phone[] | null>(() => mobile ? null : saved().phones);
  const [removing, setRemoving] = useState<Phone | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [asking, setAsking] = useState<boolean | "code">(false);
  const invite = useSavedField();
  const code = useSavedField();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ text: string; detail?: string } | "driveFull" | null>(null);
  const [copied, setCopied] = useState(false);
  const [lookup, setLookup] = useState<{ host: string; code: string | null } | null>(null);
  const copiedTimer = useRef<number | undefined>(undefined);
  const addRow = useRef<HTMLDivElement>(null);
  const flipped = useRef(false);
  const [signingIn, setSigningIn] = useState(false);
  const signInAttempt = useRef(0);
  const opening = useRef<((relay: RelayStatus | null) => void) | null>(null);
  const endSignIn = useRef<(() => void) | null>(null);
  const presses = useRef(0);
  const mounted = useRef(true);

  const loadGoogle = useCallback(
    () => request("/api/google-account").then((body: GoogleAccountStatus) => {
      keep({ google: body });
      setGoogle(body);
      return body;
    }, () => null),
    [request],
  );

  const loadPhones = useCallback(
    () => readPhones(request).then((list) => {
      if (mobile) return list;
      if (list) keep({ phones: list });
      return saved().phones;
    }),
    [request, mobile],
  );

  useEffect(() => {
    let live = true;
    let requested = 0;
    let applied = 0;
    const load = () => {
      const id = ++requested;
      return request("/api/phone-relay/status")
        .then((body: RelayStatus) => {
          if (!live || id <= applied) return;
          applied = id;
          if (!mobile) keep({ status: body });
          setStatus(body);
          setRefused(null);
          setNow(Date.now());
        })
        .catch((cause) => {
          if (!live || id <= applied) return;
          applied = id;
          const denied = cause?.status === 403 || cause?.status === 404;
          if (mobile && denied) setStatus(null);
          setRefused(denied ? "denied" : "error");
        });
    };
    void load();
    if (!mobile) void loadGoogle();
    const timer = window.setInterval(load, STATUS_POLL_MS);
    return () => {
      live = false;
      window.clearInterval(timer);
      window.clearTimeout(copiedTimer.current);
    };
  }, [request, loadGoogle, mobile]);

  // The held Google tab hears each status until it is sent on, and is let go with this view.
  useEffect(() => {
    if (status) opening.current?.(status);
  }, [status]);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      presses.current++;
      opening.current?.(null);
      endSignIn.current?.();
    };
  }, []);

  const enabled = status?.enabled === true;
  const answered = status !== null;
  const pairable = enabled && status?.state === "connected" && Boolean(status.host);
  useEffect(() => onPairable?.(pairable), [pairable, onPairable]);
  useEffect(() => {
    if (!enabled && mobile) {
      setPhones(null);
      setRemoving(null);
      return;
    }
    if (!answered) return;
    let live = true;
    const load = () => void loadPhones().then((list) => {
      if (live && list) setPhones(list);
      // The PC page holds its code back until this answers: no answer must not hide the code.
    }, () => { if (live && !mobile) setPhones((list) => list ?? []); });
    load();
    const timer = window.setInterval(load, STATUS_POLL_MS);
    return () => {
      live = false;
      window.clearInterval(timer);
    };
  }, [answered, enabled, refresh, loadPhones, mobile]);

  // While a retry is scheduled: tick its countdown.
  const retrying = status?.state === "reconnecting" && status.nextRetryAt !== null;
  useEffect(() => {
    if (!retrying) return;
    const tick = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(tick);
  }, [retrying]);

  // Unknown until the first answer: the row paints at once, a placeholder where the switch goes, never a false Off.
  const known = status !== null || refused !== null;

  const run = async <T,>(work: () => Promise<T>, failure: (cause: unknown) => { text: string; detail?: string }) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      return await work();
    } catch (cause) {
      setError(isDriveFull(cause) ? "driveFull" : failure(cause));
    } finally {
      setBusy(false);
    }
  };

  // The phones come with the switch: the code must not flash by on a PC that had devices before.
  const switched = async (next: RelayStatus) => {
    flipped.current = next.enabled;
    if (next.enabled) await loadPhones().then((list) => { if (list) setPhones(list); }, () => {});
    setStatus(next);
    return next;
  };
  const save = (on: boolean) =>
    run(
      async () => {
        const next = await switched(await request("/api/phone-relay", { method: "PUT", body: JSON.stringify({ enabled: on }) }));
        trackSetting("phoneAccess", on ? "off" : "on", on ? "on" : "off");
        return next;
      },
      () => ({ text: t("settings.phoneAccess.saveError") }),
    );
  const setupError = (cause: unknown) => {
    // The service's own words: the refusal names are decided from them, and Details shows them.
    const message = serverWords(cause);
    const known = REFUSED.get(message);
    return known ? { text: t(known) } : { text: t("settings.phoneAccess.setup.error"), detail: message || undefined };
  };
  const join = () =>
    run(
      async () => {
        const submitted = invite.receipt();
        setStatus(await request("/api/phone-relay/enroll", { method: "POST", body: JSON.stringify({ invite: invite.draft?.trim() }) }));
        submitted();
      },
      setupError,
    );
  const setUp = () =>
    run(
      async () => {
        const submitted = code.receipt();
        setStatus(await request("/api/phone-relay/setup", { method: "POST", body: JSON.stringify({ code: code.draft?.trim() }) }));
        submitted();
      },
      setupError,
    );
  const joinWithGoogle = () =>
    run(
      async () => switched(await request("/api/phone-relay/google-enroll", { method: "POST" })),
      (cause) => {
        onNoRelay();
        return { text: t(serverWords(cause) === "relay-full" ? "settings.devices.reachFull" : starter ? "settings.phoneAccess.state.rejected" : unavailableKey) };
      },
    );
  const remove = (phone: Phone) =>
    run(
      async () => {
        await request(`/api/phone/devices/${encodeURIComponent(phone.id)}`, { method: "DELETE" });
        phoneReads.shown = phoneReads.asked;
        if (!mobile) keep({ phones: saved().phones?.filter((candidate) => candidate.id !== phone.id) ?? null });
        setPhones((list) => list && list.filter((candidate) => candidate.id !== phone.id));
        trackFeature("phone.unpair");
      },
      () => ({ text: t("settings.phoneAccess.removeError") }),
    );
  // A second press reopens the browser: the desktop app drops the attempt before it.
  const signIn = async () => {
    const account = window.ogb?.googleAccount;
    if (!account) return false;
    const attempt = ++signInAttempt.current;
    setSigningIn(true);
    setError(null);
    const result = await account.signIn({ hold: true }).catch(() => ({ ok: false as const, error: "exchange-failed" as const }));
    if (attempt !== signInAttempt.current) return false;
    setSigningIn(false);
    if (result.ok) {
      await loadGoogle();
      return attempt === signInAttempt.current;
    }
    const failure = googleSignInError(result.error);
    if (failure) setError({ text: t(failure) });
    if (starter) starter.close(failure ? t(failure) : undefined);
    return false;
  };
  endSignIn.current = starter && signingIn ? () => {
    signInAttempt.current++;
    void window.ogb?.googleAccount?.cancel();
  } : null;
  const configured = status?.configured === true;
  const joinable = !configured && status?.joinable === true;
  const turnOn = () => (joinable ? joinWithGoogle() : save(true));
  const confirm = async () => {
    setAsking(false);
    // On first open the account read can still be out: wait for it, so a signed-out PC signs in first.
    const press = ++presses.current;
    const over = () => Boolean(starter) && press !== presses.current;
    const account = await phoneAccessSignInAccount(google, loadGoogle);
    if (over()) return;
    if (starter?.left()) return starter.close();
    if (!account) return void turnOn();
    if (!(await signIn())) return;
    if (over()) return void account.finish(null);
    if (starter?.left()) {
      void account.finish(null);
      return starter.close();
    }
    // The Google tab waits here: it opens this PC's relay dashboard only once the PC is on it.
    const send = (on: RelayStatus | null) => {
      // Until connected, this PC's certificate may not be issued yet.
      if (on && live(on) && on.state !== "connected") return;
      opening.current = null;
      void account.finish(on && live(on) && on.base ? on.base : null);
    };
    const on = await turnOn();
    opening.current = send;
    // Devices may have closed while this PC signed in or joined.
    send(mounted.current ? on ?? null : null);
  };
  const link = status?.host ? `https://${status.host}/` : null;
  const door = status?.host?.endsWith(`.${FRONT_DOOR}`) === true;
  const shown = door ? FRONT_DOOR : status?.host?.replace(/^(.{4}).{12}\./, "$1….");
  const copy = async () => {
    if (!link) return;
    try {
      await navigator.clipboard.writeText(door && !mobile ? `https://${FRONT_DOOR}/` : link);
      setCopied(true);
      window.clearTimeout(copiedTimer.current);
      copiedTimer.current = window.setTimeout(() => setCopied(false), 1200);
    } catch {}
  };

  const codeField = (value: string, change: (value: string) => void) => (
    <input
      value={value}
      onChange={(event) => {
        change(event.target.value);
        setError(null);
      }}
      aria-label={t("settings.phoneAccess.setup.code")}
      placeholder={locale === "en" ? "Setup code" : t("settings.phoneAccess.setup.code")}
      autoComplete="off"
      spellCheck={false}
      className={input}
    />
  );
  const codeForm = (value: string, change: (value: string) => void, submit: () => void) => (
    <form
      data-phone-access-setup
      className="mt-2 flex gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (value.trim()) submit();
      }}
    >
      {codeField(value, change)}
      <button type="submit" disabled={busy || !value.trim()} className={button}>
        {t("settings.phoneAccess.setup.submit")}
      </button>
    </form>
  );

  // Without a relay a sign-in cannot turn this on: the row offers Tailscale instead.
  const signedOut = known && (configured || joinable) && needsGoogleSignIn(google);
  const unavailable = known && ((refused && !status) || status?.available === false || (!configured && status?.available !== true));
  const blocked = !enabled && (unavailable || (known && !configured && !joinable));
  const asksSignIn = !enabled && !unavailable && signedOut && Boolean(window.ogb?.googleAccount);
  useEffect(() => onSignIn?.(asksSignIn ? () => setAsking("code") : null), [asksSignIn, onSignIn]);
  // Only a switch that can do something is a switch.
  const control = onPc !== null
    ? status && <span className="shrink-0 text-[13px] text-ink-secondary">{t(enabled ? "settings.devices.on" : "settings.phoneAccess.state.off")}</span>
    : !known ? <span data-switch-pending="" aria-hidden="true" className={cn(cnSwitch(false), "animate-pulse motion-reduce:animate-none")} />
      : blocked ? <button type="button" onClick={onNoRelay} className={ROW_BUTTON}>{t("settings.devices.setUpTailscale")}</button> : (
        <button
          type="button"
          role="switch"
          aria-checked={enabled}
          aria-label={reach}
          disabled={busy}
          onClick={() => (enabled ? void save(false) : setAsking(true))}
          className={cn(cnSwitch(enabled), signingIn && "animate-pulse motion-reduce:animate-none")}
        >
          <span className={cnKnob(enabled)} />
        </button>
      );

  const tag = localeTag(locale);
  const day = (ms: number) => new Date(ms).toLocaleDateString(tag, { month: "short", day: "numeric" });
  const moment = (ms: number) => new Date(ms).toLocaleString(tag, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  const lastUsed = (ms: number) => {
    const days = Math.max(0, Math.round((new Date().setHours(0, 0, 0, 0) - new Date(ms).setHours(0, 0, 0, 0)) / 86_400_000));
    return t("settings.devices.lastUsed", { when: days < 7 ? new Intl.RelativeTimeFormat(tag, { numeric: "auto" }).format(-days, "day") : day(ms) });
  };
  const retryIn = status?.nextRetryAt ? Math.max(1, Math.ceil((status.nextRetryAt - now) / 1000)) : null;
  const state = status?.state ?? "off";
  const stateText =
    state === "reconnecting"
      ? retryIn
        ? t("settings.phoneAccess.state.retrying", { seconds: retryIn })
        : t("settings.phoneAccess.state.connecting")
      : state === "cert-error"
        ? t("settings.phoneAccess.state.certError")
        : state === "enrolling"
          ? t("settings.phoneAccess.setup.help")
          : t(`settings.phoneAccess.state.${state}`);
  const connected = enabled && state === "connected";
  // Only app.getwink.dev has a page to type the code into.
  const codeShown = connected && door;
  const codeHost = codeShown ? status?.host : null;
  const openCode = lookup && lookup.host === codeHost ? lookup.code : null;
  useEffect(() => onOpenCode?.(openCode), [openCode, onOpenCode]);
  useEffect(() => {
    if (!codeHost || starter) return;
    let live = true;
    void request("/api/phone-relay/code").then((body: { code: string | null }) => {
      if (live) setLookup({ host: codeHost, code: body.code });
    }, () => {});
    return () => {
      live = false;
      setLookup(null);
    };
  }, [codeHost, request]);
  const needsInvite = enabled && (state === "enrolling" || status?.problem === "revoked" || status?.problem === "ticket-expired");
  // Off with an error: the relay client failed to load or start.
  const failed = enabled && state === "off" && status?.lastError !== null;
  const started = useRef(false);
  useEffect(() => {
    if (!starter || !known || busy || signingIn) return;
    if (error) starter.close(error === "driveFull" ? t("errors.request") : error.text);
    else if (refused) starter.close(t("errors.request"));
    else if (blocked || failed) {
      onNoRelay();
      starter.close(t("settings.phoneAccess.state.rejected"));
    } else if (retrying || needsInvite || status?.problem || state === "cert-error" || state === "rejected") starter.close(stateText);
    else if (pairable) starter.ready();
    else if (!enabled && !started.current) {
      started.current = true;
      void confirm();
    }
  }, [starter, known, busy, signingIn, error, refused, blocked, failed, retrying, needsInvite, status, state, pairable, enabled, stateText, onNoRelay, t]);
  const qr = link && (
    <div data-relay-qr data-url={link} className={cn("shrink-0 rounded-lg bg-white p-3", !mobile && "ring-1 ring-hairline/70")} aria-label={t("settings.devices.openAnywhere")}>
      <QRCodeSVG value={link} size={mobile ? 168 : 144} level="M" bgColor="#ffffff" fgColor="#111111" />
    </div>
  );

  const mobileRows = (pc: NonNullable<PhoneAccessProps["mobilePc"]>) => {
    if (!known) return <PendingRow sub />;
    if (refused === "denied") {
      return <DeviceRow name={t("settings.devices.addAnother")} sub={t("settings.devices.restricted", pc)} />;
    }
    if (!pairable || !status?.host) {
      const help = !status ? t("errors.request") : unavailable || !configured ? t(unavailableKey) : onPc;
      return <DeviceRow name={reach} sub={help ?? undefined} />;
    }
    return (
      <Fragment key={status.host}>
        <MobileGoogle name={pc.name} site={door ? FRONT_DOOR : status.host} qr={qr} code={openCode} copy={copy} copied={copied} />
        {codeRow}
      </Fragment>
    );
  };

  const full = (enabled && isDriveFull(status?.lastError)) || (error === "driveFull" && !asking);
  const notes = full ? <div data-phone-access-error className={note}><DriveFull /></div> : <>
    {mobile && enabled && !connected ? <p data-phone-access-state={state} className={note}>{stateText}</p> : null}
    {enabled && !status?.problem && status?.lastError ? (
      <div data-phone-access-error className={note}>
        <p>{connected ? t("settings.phoneAccess.renewalError") : status.lastError}</p>
        {connected && <ErrorDetails raw={status.lastError} />}
      </div>
    ) : null}
    {enabled && status?.problem ? (
      <div role="alert" className="mt-2 rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-[12.5px] leading-relaxed text-danger">
        {t(PROBLEM[status.problem])}
      </div>
    ) : null}
    {!mobile && failed ? codeForm(code.draft ?? "", code.change, () => void setUp()) : null}
    {!mobile && needsInvite ? codeForm(invite.draft ?? "", invite.change, () => void join()) : null}
    {error && error !== "driveFull" && !asking ? (
      <div role="alert" className="mt-2 text-[12.5px] text-danger">
        <p>{error.text}</p>
        <ErrorDetails raw={error.detail} />
      </div>
    ) : null}
  </>;
  const noted = failed || needsInvite || (enabled && Boolean(status?.problem || status?.lastError)) || (error !== null && !asking);
  const sub = onPc ?? (enabled && !connected && !full ? <span data-phone-access-state={state}>{failed ? t("settings.phoneAccess.state.rejected") : stateText}</span>
    : blocked ? t(unavailableKey)
      : signingIn ? t("settings.sync.waitingGoogle")
        : busy && !enabled ? t("settings.phoneAccess.state.connecting")
          : signedOut && !enabled ? t("settings.devices.reachSignIn") : google?.email);
  const settled = enabled && Boolean(phones?.some((phone) => !phone.tailnet));
  const listed = enabled ? phones : phones?.filter((phone) => phone.tailnet);
  // The code is up or on its way.
  const ready = connected || (status !== null && live(status));
  const line = settled || (enabled ? !ready : blocked || onPc !== null) ? null : t(enabled || !known ? "settings.devices.addHelp" : "settings.devices.turnOnHelp");
  const { recent, older } = signIns(!mobile && listed ? listed : [], now);
  const phoneRow = (phone: Phone) => {
    const twin = listed?.some((other) => other.id !== phone.id && other.name === phone.name);
    const Icon = phoneIcon[phoneKind(phone.name)];
    const dates = twin ? t("settings.phoneAccess.phoneMeta", { paired: moment(phone.createdAt), seen: moment(phone.lastSeenAt) }) : lastUsed(phone.lastSeenAt);
    return (
      <DeviceRow
        key={phone.id}
        icon={mobile ? undefined : <Icon className={ROW_ICON} />}
        name={phone.name}
        sub={mobile ? dates.split(" · ").map((date) => <span key={date} className="block">{date}</span>) : dates}
        control={
          <button type="button" disabled={busy} onClick={() => mobile ? setRemoving(phone) : void remove(phone)} aria-label={t("settings.phoneAccess.removeAria", { name: twin ? `${phone.name} (${moment(phone.createdAt)})` : phone.name })} className={ROW_BUTTON}>
            {t("settings.phoneAccess.remove")}
          </button>
        }
      />
    );
  };

  if (starter) return signingIn ? starter.waiting(() => void confirm()) : null;

  return (
    <>
      {mobilePc ? <>
        <DevicesSection title={t("settings.devices.connectedTo", mobilePc)} data-this-pc="" after={notes}>{mobileRows(mobilePc)}</DevicesSection>
        {pcs}
        {enabled ? (
          <DevicesSection title={t("settings.devices.signedInTo", mobilePc)} data-signed-in="">
            {phones?.length === 0 ? <DeviceRow name={t("settings.devices.noneSignedIn")} /> : phones?.map(phoneRow) ?? <PendingRow sub />}
          </DevicesSection>
        ) : null}
      </> : <>
        <YourDevices alone={!enabled} header={(here, others) => (
          <ReachCard line={line} name={reach} sub={sub} control={control}
            picture={<DevicePicture here={here} others={enabled ? others : []} phones={(enabled ? recent : []).map(({ id, name }) => ({ id, name, kind: phoneKind(name) }))} />}>
            <Fold open={noted} keep>{notes}</Fold>
          </ReachCard>
        )} />
        <Fold open={enabled || Boolean(listed?.length)} keep onOpened={() => flipped.current && !settled && revealOnOpen(addRow.current)}>
          <DevicesSection data-signed-in="" title={t("settings.devices.signedInHere", { pc: t(mac ? "settings.devices.currentMac" : "settings.devices.currentPc") })} hideTitle={!listed?.length}>
            <Fold open={phones?.length !== 0} keep>
              {!phones ? <PendingRow sub /> : recent.map(phoneRow)}
              {older.length > 0 && <OlderSignIns phones={older} row={phoneRow} />}
            </Fold>
            {(enabled || !listed?.length) && <AddDevice
              row={addRow}
              // Which shape the row takes hangs on the phones: wait for them, so the code never flashes by.
              qr={connected && phones ? qr : null}
              ready={ready && phones !== null}
              settled={settled}
              email={google?.email}
              site={shown}
              copy={() => void copy()}
              copied={copied}
            />}
          </DevicesSection>
        </Fold>
      </>}

      {mobilePc && enabled && removing && (
        <ConfirmDialog title={<span className="wrap-anywhere">{t("settings.devices.removePhone", { device: removing.name, name: mobilePc.name })}</span>}
          confirmLabel={t("settings.phoneAccess.remove")} cancelLabel={t("settings.phoneAccess.cancel")} confirmDisabled={busy}
          onCancel={() => setRemoving(null)} onConfirm={() => {
            setRemoving(null);
            void remove(removing);
          }} />
      )}

      {asking ? (
        <ConfirmDialog
          title={t("settings.devices.reachConfirm")}
          body={asking === "code" ? t("settings.devices.reachConfirmBodyCode") : onFrontDoor(status) ? t("settings.devices.reachConfirmBody", { door: FRONT_DOOR }) : t("settings.devices.reachConfirmBodyOther")}
          confirmLabel={t("settings.devices.turnOn")}
          cancelLabel={t("settings.phoneAccess.cancel")}
          danger={false}
          confirmDisabled={busy}
          onConfirm={() => void confirm()}
          onCancel={() => {
            setAsking(false);
            setError(null);
          }}
        />
      ) : null}
    </>
  );
}
