import { Fragment, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Check, ChevronDown, Copy } from "lucide-react";
import { QRCodeSVG } from "qrcode.react";

import { localeTag, useI18n, type MessageKey } from "@/lib/i18n";
import { googleSignInError } from "@/lib/google-signin-error";
import { cn } from "@/lib/cn";
import { needsGoogleSignIn, phoneAccessSignInAccount, type GoogleAccountStatus } from "@/lib/phone-access-sign-in";
import { api } from "@/state/store";
import { ConfirmDialog } from "./ConfirmDialog";
import { DeviceRow, DevicesSection, PendingRow } from "./DeviceRows";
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
}

const STATUS_POLL_MS = 3_000;
// The sign-in page lists only PCs on its own relay base.
const FRONT_DOOR = "app.getwink.dev";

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
  `relative h-6 w-11 shrink-0 rounded-full transition-colors disabled:opacity-50 ${on ? "bg-accent" : "bg-control"}`;
const cnKnob = (on: boolean) =>
  `absolute top-[3px] h-[18px] w-[18px] rounded-full bg-white transition-all ${on ? "left-[21px]" : "left-[3px]"}`;
const button = "rounded-lg bg-control px-3 py-2 text-[13px] text-ink hover:bg-raised-hover disabled:cursor-not-allowed disabled:opacity-50";
const input = "min-w-0 flex-1 rounded-lg border border-hairline bg-inset px-3 py-2 font-mono text-[13px] text-ink outline-none focus:border-accent";
const note = "mt-2 break-words text-[12px] leading-relaxed text-ink-secondary";

// The dashboard lists only PCs on its own relay base.
const onFrontDoor = (relay: RelayStatus | null) => (relay?.host ? relay.host.endsWith(`.${FRONT_DOOR}`) : !relay?.base || relay.base === FRONT_DOOR);
// PUT answers 200 enabled for a PC with no ticket (enrolling) or a dead one (rejected): that PC is not on.
const live = (relay: RelayStatus) => relay.enabled && !relay.problem && ["connected", "certifying", "reconnecting"].includes(relay.state);
type Saved = { status: RelayStatus | null; google: GoogleAccountStatus | null; phones: Phone[] | null };
const KEY = "omb-phone-relay";
let last: Saved | null = null;
let pending: Promise<unknown> | null = null;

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
    api("/api/phone/devices").then((body: { phones: Phone[] }) => keep({ phones: body.phones }), () => {}),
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
      <div className="mt-[11px] flex flex-wrap gap-[9px]">
        <button type="button" className={cn(ROW_BUTTON, "device-action flex-auto")} aria-expanded={showQr} aria-controls="device-qr" onClick={() => setShowQr(!showQr)}>
          {t(showQr ? "settings.devices.hideQr" : "settings.devices.showQr")}
        </button>
        <button type="button" className={cn(ROW_BUTTON, "device-action flex-auto")} onClick={copy}>
          {t(copied ? "settings.phoneLink.copied" : "settings.devices.copyLink")}
        </button>
      </div>
      <Fold open={showQr} id="device-qr"><div className="mt-3 flex justify-center">{qr}</div></Fold>
      {code && <>
        <button type="button" className="device-disclosure" aria-expanded={find} aria-controls="device-find" onClick={() => setFind(!find)}>
          <span>{t("settings.devices.findByCode", { name })}</span>
          <ChevronDown size={16} aria-hidden="true" className="shrink-0" />
        </button>
        <Fold open={find} id="device-find">
          <div data-open-code="">
            <RoomCode code={code} short={code} label="" hint={t("settings.devices.findByCodeHelp", { name, site })} />
          </div>
        </Fold>
      </>}
    </DeviceRow>
  );
}

type PhoneAccessProps = {
  request?: typeof api;
  refresh?: number;
  onPairable?: (ready: boolean) => void;
  onNoRelay: () => void;
  onSignIn?: (open: (() => void) | null) => void;
  onPc?: string | null;
  mobilePc?: { name: string; pc: string };
  codeRow?: ReactNode;
  pcs?: ReactNode;
};

/** Only this PC can change relay settings. A phone waits for fresh access before showing any saved details. */
export function PhoneAccessSettings({ request = api, refresh = 0, onPairable, onNoRelay, onSignIn, onPc = null, mobilePc, codeRow, pcs }: PhoneAccessProps) {
  const { t, locale } = useI18n();
  const mac = window.ogb?.platform === "darwin";
  const unavailableKey = mac ? "settings.devices.reachUnavailableMac" : "settings.devices.reachUnavailable";
  const mobile = mobilePc !== undefined;
  const [status, setStatus] = useState<RelayStatus | null>(() => mobile ? null : saved().status);
  const [refused, setRefused] = useState<"denied" | "error" | null>(null);
  const [google, setGoogle] = useState<GoogleAccountStatus | null>(() => mobile ? null : saved().google);
  const [phones, setPhones] = useState<Phone[] | null>(() => mobile ? null : saved().phones);
  const [removing, setRemoving] = useState<Phone | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [asking, setAsking] = useState<boolean | "code">(false);
  const [invite, setInvite] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [lookup, setLookup] = useState<{ host: string; code: string | null } | null>(null);
  const copiedTimer = useRef<number | undefined>(undefined);
  const [signingIn, setSigningIn] = useState(false);
  const signInAttempt = useRef(0);
  const opening = useRef<((relay: RelayStatus | null) => void) | null>(null);
  const mounted = useRef(true);

  const loadGoogle = useCallback(
    () => request("/api/google-account").then((body: GoogleAccountStatus) => {
      keep({ google: body });
      setGoogle(body);
      return body;
    }, () => null),
    [request],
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
      opening.current?.(null);
    };
  }, []);

  const enabled = status?.enabled === true;
  const pairable = enabled && status?.state === "connected" && Boolean(status.host);
  useEffect(() => onPairable?.(pairable), [pairable, onPairable]);
  useEffect(() => {
    if (!enabled) {
      if (mobile) {
        setPhones(null);
        setRemoving(null);
      }
      return;
    }
    let live = true;
    const load = () => void request("/api/phone/devices").then((body: { phones: Phone[] }) => {
      if (!live) return;
      if (!mobile) keep({ phones: body.phones });
      setPhones(body.phones);
    }, () => {});
    load();
    const timer = window.setInterval(load, STATUS_POLL_MS);
    return () => {
      live = false;
      window.clearInterval(timer);
    };
  }, [enabled, refresh, request, mobile]);

  // While a retry is scheduled: tick its countdown.
  const retrying = status?.state === "reconnecting" && status.nextRetryAt !== null;
  useEffect(() => {
    if (!retrying) return;
    const tick = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(tick);
  }, [retrying]);

  // Unknown until the first answer: the row paints at once, a placeholder where the switch goes, never a false Off.
  const known = status !== null || refused !== null;

  const run = async <T,>(work: () => Promise<T>, failure: (cause: unknown) => string) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      return await work();
    } catch (cause) {
      setError(failure(cause));
    } finally {
      setBusy(false);
    }
  };

  const save = (on: boolean) =>
    run(
      async () => {
        const next: RelayStatus = await request("/api/phone-relay", { method: "PUT", body: JSON.stringify({ enabled: on }) });
        setStatus(next);
        trackSetting("phoneAccess", on ? "off" : "on", on ? "on" : "off");
        return next;
      },
      () => t("settings.phoneAccess.saveError"),
    );
  const setupError = (cause: unknown) => {
    const message = cause instanceof Error ? cause.message : String(cause);
    const known = REFUSED.get(message);
    return known ? t(known) : t("settings.phoneAccess.setup.error", { message });
  };
  const join = () =>
    run(
      async () => {
        setStatus(await request("/api/phone-relay/enroll", { method: "POST", body: JSON.stringify({ invite: invite.trim() }) }));
        setInvite("");
      },
      setupError,
    );
  const setUp = () =>
    run(
      async () => {
        setStatus(await request("/api/phone-relay/setup", { method: "POST", body: JSON.stringify({ code: code.trim() }) }));
        setCode("");
      },
      setupError,
    );
  const joinWithGoogle = () =>
    run(
      async () => {
        const next: RelayStatus = await request("/api/phone-relay/google-enroll", { method: "POST" });
        setStatus(next);
        return next;
      },
      (cause) => {
        onNoRelay();
        return t(cause instanceof Error && cause.message === "relay-full" ? "settings.devices.reachFull" : unavailableKey);
      },
    );
  const remove = (phone: Phone) =>
    run(
      async () => {
        await request(`/api/phone/devices/${encodeURIComponent(phone.id)}`, { method: "DELETE" });
        if (!mobile) keep({ phones: saved().phones?.filter((candidate) => candidate.id !== phone.id) ?? null });
        setPhones((list) => list && list.filter((candidate) => candidate.id !== phone.id));
        trackFeature("phone.unpair");
      },
      () => t("settings.phoneAccess.removeError"),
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
    if (failure) setError(t(failure));
    return false;
  };
  const configured = status?.configured === true;
  const joinable = !configured && status?.joinable === true;
  const turnOn = () => (joinable ? joinWithGoogle() : save(true));
  const confirm = async () => {
    setAsking(false);
    // On first open the account read can still be out: wait for it, so a signed-out PC signs in first.
    const account = await phoneAccessSignInAccount(google, loadGoogle);
    if (!account) return void turnOn();
    if (!(await signIn())) return;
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

  // Without a relay a sign-in cannot turn this on: the switch opens the other ways instead.
  const signedOut = known && (configured || joinable) && needsGoogleSignIn(google);
  const unavailable = known && ((refused && !status) || status?.available === false || (!configured && status?.available !== true));
  const toggle = (
    <button
      type="button"
      role="switch"
      aria-checked={enabled}
      aria-label={t("settings.devices.reach")}
      disabled={busy || onPc !== null || (!enabled && unavailable)}
      onClick={() => {
        if (enabled) return void save(false);
        // No relay: no one sent a setup code, so go to the other ways to connect.
        if (!configured && !joinable) return void onNoRelay();
        setAsking(true);
      }}
      className={cnSwitch(enabled)}
    >
      <span className={cnKnob(enabled)} />
    </button>
  );
  // Already on: keep the switch so turning it off never needs a sign-in.
  const asksSignIn = !enabled && !unavailable && signedOut && Boolean(window.ogb?.googleAccount);
  useEffect(() => onSignIn?.(asksSignIn ? () => setAsking("code") : null), [asksSignIn, onSignIn]);
  const control = !known
    ? <span data-switch-pending="" aria-hidden="true" className="h-6 w-11 shrink-0 animate-pulse rounded-full bg-control motion-reduce:animate-none" />
    : asksSignIn ? (
      <button type="button" onClick={() => setAsking(true)} className={ROW_BUTTON}>
        {t("settings.devices.signIn")}
      </button>
    ) : onPc !== null && !status ? null : toggle;
  const sub = onPc ?? (enabled ? google?.email : unavailable || (known && !configured && !joinable) ? t(unavailableKey) : signedOut ? t(signingIn ? "settings.sync.waitingGoogle" : "settings.devices.reachSignIn") : google?.email);

  const tag = localeTag(locale);
  const day = (ms: number) => new Date(ms).toLocaleDateString(tag, { month: "short", day: "numeric" });
  const moment = (ms: number) => new Date(ms).toLocaleString(tag, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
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
  useEffect(() => {
    if (!codeHost) return;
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
  const qr = link && (
    <div data-relay-qr data-url={link} className={mobile ? "rounded-lg bg-white p-3" : "shrink-0 rounded-lg bg-white p-2 max-[379px]:[&>svg]:size-[88px]"} aria-label={t("settings.devices.openAnywhere")}>
      <QRCodeSVG value={link} size={mobile ? 168 : 104} level="M" bgColor="#ffffff" fgColor="#111111" />
    </div>
  );

  const mobileRows = (pc: NonNullable<PhoneAccessProps["mobilePc"]>) => {
    if (!known) return <PendingRow sub />;
    if (refused === "denied") {
      return <DeviceRow name={t("settings.devices.addAnother")} sub={t("settings.devices.restricted", pc)} />;
    }
    if (!pairable || !status?.host) {
      const help = !status ? t("errors.request") : unavailable || !configured ? t(unavailableKey) : onPc;
      return <DeviceRow name={t("settings.devices.reach")} sub={help ?? undefined} />;
    }
    return (
      <Fragment key={status.host}>
        <MobileGoogle name={pc.name} site={door ? FRONT_DOOR : status.host} qr={qr} code={openCode} copy={copy} copied={copied} />
        {codeRow}
      </Fragment>
    );
  };

  return (
    <>
      <DevicesSection
        title={mobilePc ? t("settings.devices.connectedTo", mobilePc) : t(mac ? "settings.devices.thisMac" : "settings.devices.thisPc")}
        data-this-pc=""
        after={<>
          {enabled && !connected ? <p data-phone-access-state={state} className={note}>{stateText}</p> : null}
          {enabled && !status?.problem && status?.lastError ? (
            <p data-phone-access-error className={note}>
              {connected ? t("settings.phoneAccess.renewalError", { message: status.lastError }) : status.lastError}
            </p>
          ) : null}
          {enabled && status?.problem ? (
            <div role="alert" className="mt-2 rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-[12.5px] leading-relaxed text-danger">
              {t(PROBLEM[status.problem])}
            </div>
          ) : null}
          {!mobile && failed ? codeForm(code, setCode, () => void setUp()) : null}
          {!mobile && needsInvite ? codeForm(invite, setInvite, () => void join()) : null}
          {error && !asking ? <p role="alert" className="mt-2 text-[12.5px] text-danger">{error}</p> : null}
        </>}
      >
        {mobilePc ? mobileRows(mobilePc) : <>
        <DeviceRow name={t("settings.devices.reach")} sub={sub} control={control} />
        {connected && link ? (
          <div data-account-row="" className="min-w-0 border-hairline/70 [&+&]:border-t">
            <div className="flex items-start gap-4">
              {qr}
              <div className="min-w-0 flex-1">
                <div className="text-[13px] font-medium leading-[18px] text-ink">{t("settings.devices.openAnywhere")}</div>
                <div className="mt-1.5 flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
                  <span data-relay-link="" className="min-w-0 truncate text-[13px] text-ink">{shown}</span>
                  <button type="button" onClick={() => void copy()} className={cn(ROW_BUTTON, "gap-1.5")}>
                    {copied ? <Check size={13} className="text-success" /> : <Copy size={13} />}
                    {copied ? t("settings.phoneLink.copied") : t("settings.phoneLink.copy")}
                  </button>
                </div>
                <div className="mt-1.5 break-keep text-[11px] leading-[1.35] text-ink-secondary">{t("settings.devices.openAnywhereHelp")}</div>
                {codeShown && openCode ? (
                  <div data-open-code="" className="mt-2.5">
                    <RoomCode code={openCode} short={openCode} label={t("settings.devices.openCode")} hint={t("settings.devices.openCodeHint", { site: FRONT_DOOR })} />
                  </div>
                ) : null}
              </div>
            </div>
          </div>
        ) : null}
        {codeRow}
        </>}
      </DevicesSection>

      {pcs}

      {enabled ? (
        <DevicesSection title={mobilePc ? t("settings.devices.signedInTo", mobilePc) : t("settings.devices.signedInHere")} data-signed-in="">
          {!phones ? <PendingRow sub /> : phones.length ? phones.map((phone) => {
            const twin = phones.some((other) => other.id !== phone.id && other.name === phone.name);
            const when = twin ? moment : day;
            return (
              <DeviceRow
                key={phone.id}
                name={phone.name}
                sub={t("settings.phoneAccess.phoneMeta", { paired: when(phone.createdAt), seen: when(phone.lastSeenAt) })}
                control={
                  <button type="button" disabled={busy} onClick={() => mobile ? setRemoving(phone) : void remove(phone)} aria-label={t("settings.phoneAccess.removeAria", { name: twin ? `${phone.name} (${moment(phone.createdAt)})` : phone.name })} className={ROW_BUTTON}>
                    {t("settings.phoneAccess.remove")}
                  </button>
                }
              />
            );
          }) : <DeviceRow name={t("settings.devices.noneSignedIn")} />}
        </DevicesSection>
      ) : null}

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
