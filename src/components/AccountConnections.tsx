import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Ellipsis } from "lucide-react";
import { api, useStore, type InstanceInfo } from "@/state/store";
import { emailNames } from "@/lib/account-email-names";
import { accountReady, type UsageAccount } from "@/lib/accounts";
import { needsPaidPlan } from "../../shared/model-selection";
import { cn } from "@/lib/cn";
import { engineSignInFlow } from "@/lib/devices-setup";
import { afterFold } from "@/lib/fold-press";
import { useI18n } from "@/lib/i18n";
import { revealOnOpen } from "@/lib/reveal-on-open";
import { serverWords } from "@/lib/server-error-text";
import { usePresence } from "@/lib/use-presence";
import { safeProviderText } from "@/lib/safe-provider-text";
import { signOutRefusal } from "@/lib/sign-out-reason";
import { isTerminalSkin, useSkin } from "@/lib/skins";
import type { UsageBoardAccount } from "@/lib/usage-board";
import { useUsageBoard } from "@/lib/use-usage-board";
import { shownLogin } from "../../shared/usage-identity";
import { useIsPhone } from "@/lib/use-phone-swipe";
import { ordered, reorderable, useUsageDrag } from "@/lib/use-usage-drag";
import { AccountNameEditor, type SavedAccountName } from "./AccountNameEditor";
import { ConfirmDialog } from "./ConfirmDialog";
import { Fold } from "./Fold";
import { engineChecking, joinable, loginFailure, useEngineSignIn } from "./EngineSetup";
import { ProviderBrandMark } from "./ProviderIcons";
import { ROW_BUTTON } from "./SettingsPrimitives";
import { ACCOUNT_ROW, AccountGroup, OrderFailed } from "./UsageDesk";

const LINE = "flex min-h-7 items-center";
const STRONG_BUTTON = cn(ROW_BUTTON, "text-ink");

function signInPending(account: UsageAccount): boolean {
  return !accountReady(account) && (account.loginState === "pending" || (!account.loginState && account.accountState === "pending"));
}

/** With the engine mark it is the engine's header, its actions the one slot on the right; without, a line inside an account row. */
export function ConnectionRow({ mark, label, actions, children }: { mark?: ReactNode; label: ReactNode; actions?: ReactNode; children?: ReactNode }) {
  const head = Boolean(mark);
  return (
    <div className="min-w-0 break-keep text-[12px] text-ink-secondary">
      <div data-engine-head={head ? "" : undefined} className="flex items-start gap-2">
        {head && <span className={`${LINE} w-4 shrink-0`}>{mark}</span>}
        <div className={`${LINE} min-w-0 flex-1 gap-2`}>{label}</div>
        {actions && <div data-engine-slot={head ? "" : undefined} className={`${LINE} max-w-[65%] shrink-0 justify-end gap-2 whitespace-nowrap`}>{actions}</div>}
      </div>
      <Fold open={Boolean(children)} keep>
        <div className={cn("flex min-w-0 flex-col items-stretch gap-2", head && "pb-2 pl-6 has-[>[hidden]]:pb-0")}>{children}</div>
      </Fold>
    </div>
  );
}

/** Usage's account row head: the name line, the address under it, one control on the right. */
export function AccountHead({ name, email, control }: { name: ReactNode; email?: ReactNode; control?: ReactNode }) {
  return (
    <div data-account-head="" className="usage-account-head">
      <div className="usage-account-identity min-w-0">
        <div className="flex min-w-0 items-center gap-2">{name}</div>
        {email && <span data-account-email="" className="usage-email min-w-0 break-words">{email}</span>}
      </div>
      {control && <div className="usage-control flex h-[22px] items-center justify-end gap-2 whitespace-nowrap text-[12px] text-ink-secondary">{control}</div>}
    </div>
  );
}

export function SignInRow({ instance, mark, name, after, head, onUpdated, extra, beforeSignIn }: {
  instance: InstanceInfo; mark?: ReactNode; name?: ReactNode; after?: ReactNode;
  /** Another way to connect, beside Sign In. */
  extra?: ReactNode;
  /** Runs before the sign-in starts; false stops it. */
  beforeSignIn?: () => Promise<boolean>;
  /** Draws the line as an account row's head instead: it places the sign-in controls and the status text, and the steps fold under it. */
  head?: (actions: ReactNode, status: ReactNode) => ReactNode;
  onUpdated?: (instance: InstanceInfo) => void;
}) {
  const { t } = useI18n();
  const { connected, loading, computerOnly, deviceFlow, waiting, failed, capture, busy, loginCode, setLoginCode, start, cancel, submitCode } = useEngineSignIn(instance, onUpdated);
  const status = waiting ? t(capture.code ? "engines.enterCode" : "engines.finishInBrowser")
    : failed || (needsPaidPlan(instance.snapshot) ? t("engineConnect.paid") : "");
  const steps = waiting && (capture.code || capture.inputGeneration || failed);
  const line = !loading && (connected ? t("connections.connected") : status || t("accounts.signedOut"));
  const actions = <>{loading || connected ? null : computerOnly ? <span data-computer-only="">{t("engines.signInFromComputer")}</span> : waiting ? <>
    {capture.url && <a href={capture.url} target="_blank" rel="noreferrer" className={STRONG_BUTTON}>{t(deviceFlow ? "engines.openLink" : "engines.openAgain")}</a>}
    <button type="button" onClick={() => void cancel()} disabled={busy} className={ROW_BUTTON}>{t("engines.cancel")}</button>
  </> : <>{extra}<button type="button" disabled={busy} onClick={() => void (beforeSignIn ? beforeSignIn().then((go) => { if (go) return start(); }) : start())} className={STRONG_BUTTON}>{t("engines.signIn")}</button></>}</>;
  const detail = (name && status || steps) && <>
    {name && status && <span>{status}</span>}
    {waiting && capture.code && <code className="select-all break-all font-mono text-[14px] text-ink">{capture.code}</code>}
    {waiting && capture.inputGeneration && <form className="flex flex-wrap items-center gap-x-3 gap-y-2" onSubmit={(event) => { event.preventDefault(); void submitCode(); }}>
      <input type="password" value={loginCode} onInput={(event) => setLoginCode(event.currentTarget.value)}
        aria-label={t("accounts.loginCode")} placeholder={t("accounts.loginCode")} autoComplete="off" maxLength={4096}
        className="h-8 min-w-0 flex-1 basis-56 rounded border border-hairline bg-control px-2 text-[12px] text-ink max-md:text-[16px] [@media(pointer:coarse)]:h-11" />
      <button type="submit" disabled={busy || !loginCode} className={cn(STRONG_BUTTON, "ml-auto")}>{t("accounts.submitCode")}</button>
    </form>}
    {waiting && failed && <span>{failed}</span>}
  </>;
  if (head) return (
    <div data-one-press="" aria-live="polite">
      {head(actions, line)}
      <Fold open={Boolean(detail)} keep><div className="flex min-w-0 flex-col items-stretch gap-2 pt-2 text-[12px] text-ink-secondary">{detail}</div></Fold>
    </div>
  );
  return (
    <div data-one-press="" aria-live="polite">
      <ConnectionRow mark={mark} label={name ?? (line && <><span className="min-w-0 break-words">{line}</span>{after}</>)} actions={actions}>{detail}</ConnectionRow>
    </div>
  );
}

function ConnectionAccount({ account, label, named, emailName, revision, busy, disabled, removable, signOut, reload, reorder }: {
  account: UsageAccount;
  label: string;
  named?: UsageBoardAccount;
  /** Shown for an account without a nickname; labels keep the board name. */
  emailName?: string;
  revision: number;
  busy: boolean;
  disabled: boolean;
  /** Remove clears this row: another account of the engine stays listed, or it is an added account. */
  removable: boolean;
  signOut: () => void;
  reload: () => Promise<unknown>;
  reorder: boolean;
}) {
  const { t } = useI18n();
  const phone = useIsPhone();
  const id = useId();
  const [menu, setMenu] = useState(false);
  const [editing, setEditing] = useState(false);
  const [saved, setSaved] = useState<(SavedAccountName & { revision: number }) | null>(null);
  const version = useRef(revision);
  version.current = revision;
  const inlineNameButton = useRef<HTMLButtonElement>(null);
  const inlineEditor = useRef(false);
  const restoreFocus = useRef(false);
  const menuButton = useRef<HTMLButtonElement>(null);
  const actions = useRef<HTMLDivElement>(null);
  const name = named && saved && saved.revision >= revision ? saved : named;
  const fromEmail = name?.nickname === null && emailName ? emailName : undefined;
  const ready = accountReady(account);
  const address = ready || needsPaidPlan(account.snapshot) ? label : undefined;
  const canName = Boolean(named) && ["claudeAgent", "codex", "grokAgent", "antigravityAgent"].includes(account.driverKind);
  useEffect(() => {
    if (!menu) return;
    actions.current?.querySelector<HTMLButtonElement>("button")?.focus();
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !actions.current?.contains(event.target) && !menuButton.current?.contains(event.target)) setMenu(false);
    };
    window.addEventListener("pointerdown", outside, true);
    return () => window.removeEventListener("pointerdown", outside, true);
  }, [menu]);
  useLayoutEffect(() => {
    if (!editing && restoreFocus.current) {
      restoreFocus.current = false;
      (inlineEditor.current ? inlineNameButton : menuButton).current?.focus();
    }
  }, [editing, phone]);
  const closeEditor = () => { restoreFocus.current = true; setEditing(false); };
  const draining = account.drain && account.drain.phase !== "failed";
  // A sign-in started here keeps its steps until it ends, also on an account that reads as signed in.
  const signingIn = joinable(account) && !account.drain;
  // Its first check has not answered: neither signed in nor signed out yet.
  const checking = !ready && !account.drain && !signingIn && engineChecking(account);
  const signInRow = signingIn || (!ready && !account.drain && !checking);
  const clearable = removable && !ready;
  // A signed-out row is cleared through the same sign-out: the server marks it and Usage and Connections drop it.
  const remove = <button type="button" data-remove-account="" disabled={busy || disabled} onClick={() => { setMenu(false); signOut(); }}
    className={ROW_BUTTON}>{t("accounts.remove")}</button>;
  const controls = <>
    {phone && canName && <button type="button" disabled={busy} className={ROW_BUTTON}
      onClick={() => { inlineEditor.current = false; setMenu(false); setEditing(true); }}>{t("accounts.name.edit")}</button>}
    {(ready || account.drain?.phase === "failed") && <button type="button" disabled={busy || disabled} onClick={() => { setMenu(false); signOut(); }}
      className={ROW_BUTTON}>{t(account.drain ? "accounts.retrySignOut" : "engines.signOut")}</button>}
    {signInRow && clearable && remove}
  </>;
  const toggleMenu = () => afterFold(`${id}-actions`, () => setMenu(!menu));
  const more = <button ref={menuButton} type="button" data-connection-menu="" aria-label={t("connections.actions")} aria-expanded={menu} aria-controls={`${id}-actions`}
    onClick={toggleMenu} className={ROW_BUTTON}><Ellipsis size={14} aria-hidden="true" /></button>;
  const control = draining ? <span role="status">{t("accounts.removing")}</span> : checking ? <span aria-live="polite">{t("engines.checking")}</span>
    : phone ? more : controls;
  const head = (slot: ReactNode, email: ReactNode) => <AccountHead control={slot} email={email} name={<>
    {editing && named ? <AccountNameEditor id={account.instanceId} nickname={name?.nickname ?? null} inline
      onSaved={(next) => setSaved({ ...next, revision: version.current })} onClose={closeEditor} />
      : <button ref={inlineNameButton} type="button" data-edit-name="" disabled={!canName || busy} onClick={() => { inlineEditor.current = true; setEditing(true); }}
        data-account-email-name={fromEmail === undefined ? undefined : ""} className="min-w-0 max-w-full truncate text-left">{fromEmail ?? name?.name}</button>}
  </>} />;
  return (
    <div data-connection-account={account.instanceId} data-account-row={account.instanceId} tabIndex={-1} {...(reorder && reorderable(t("usage.desk.reorder", { name: name?.name ?? account.displayName })))} className={ACCOUNT_ROW}>
      {/* A signed-out row keeps a signed-in row's shape: its status where the address goes, Sign In beside Remove (desktop) or the menu (phone). */}
      {signInRow ? <SignInRow instance={account} name={address} onUpdated={() => void reload()} head={name ? (signIn, status) => head(<>{!phone && clearable && remove}{signIn}{phone && (canName || removable) && more}</>, address ?? status) : undefined} />
        : head(control, !checking && (named?.signIn === "free" && !draining ? <>{label} · {t("usage.chat.freePlan")}</> : label))}
      {named?.codexPromo && <p className="pb-2 text-[12px] text-ink-secondary">{t("usage.desk.codexPromo")}</p>}
      <Fold open={menu} id={`${id}-actions`} onOpened={() => revealOnOpen(actions.current)}>
        <div ref={actions} className="flex min-w-0 flex-wrap justify-end gap-2 pt-2"
          onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); setMenu(false); menuButton.current?.focus(); } }}>
          {controls}
        </div>
      </Fold>
    </div>
  );
}

/** The addition each engine waits on outlives a remount of Connections, so its failure line still shows,
 * even when the failed row was retired while Connections was closed: the server keeps that result. */
const pendingAdds = new Map<string, string>();

export function AccountConnections({ accounts, reload, update }: { accounts: UsageAccount[]; reload: () => Promise<unknown>; update?: ReactNode }) {
  const { t } = useI18n();
  const { state } = useStore();
  const { board } = useUsageBoard();
  const terminal = isTerminalSkin(useSkin());
  const [busy, setBusy] = useState(false);
  const base = accounts[0]!.accountOf ?? accounts[0]!.instanceId;
  const [adding, setAdding] = useState<string | null>(() => pendingAdds.get(base) ?? null);
  const [existingId, setExistingId] = useState<string | null>(null);
  const [error, setError] = useState<{ message: string; signInIds: string[] } | null>(null);
  // Main's sign-out waits here, holding the server's destination, until the user confirms where the bots go
  const [moving, setMoving] = useState<{ path: string; body: object; to: string } | null>(null);
  const moveDialog = usePresence(moving);
  useEffect(() => {
    if (!adding) { pendingAdds.delete(base); return; }
    pendingAdds.set(base, adding);
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const result = await api(`/api/accounts/${encodeURIComponent(adding)}/sign-in`);
        if (cancelled) return;
        if (result.state === "duplicate") {
          setExistingId(result.existingId);
          setAdding(null);
          void reload();
          return;
        }
        if (["complete", "failed", "cancelled"].includes(result.state)) {
          // A failed addition is retired with its row, so the failure line stays here.
          if (result.state === "failed") setError({ message: t(loginFailure({ loginError: result.error })), signInIds: [] });
          setAdding(null);
          return;
        }
      } catch (error) {
        if (cancelled) return;
        // The server no longer knows this addition (it restarted): nothing is left to wait on.
        if ((error as { status?: number }).status === 404) { setAdding(null); return; }
      }
      timer = setTimeout(() => void poll(), 1000);
    };
    void poll();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [adding, base, reload]);
  useEffect(() => {
    if (error?.signInIds.length && !accounts.some((account) => error.signInIds.includes(account.instanceId)
      && signInPending(account))) setError(null);
  }, [accounts, error]);
  const drag = useUsageDrag([{ base, accounts: accounts.map((account) => ({ id: account.instanceId })) }]);
  // Usage shows one row per sign-in; the base signed in as an added account folds into that account's row here too.
  const folded = board?.engines.find((engine) => engine.base === base)?.duplicates ?? [];
  const shown = accounts.filter((account) => !folded.includes(account.instanceId));
  const emailed = emailNames(board?.engines.find((engine) => engine.base === base), state.instances);
  const login = accounts[0]!.install?.login;
  const { device, computerOnly } = engineSignInFlow(login, true);
  const mutate = async (path: string, body: object, sourceId?: string) => {
    if (busy) return;
    const signInIds = accounts.filter(signInPending).map((account) => account.instanceId);
    setBusy(true);
    setError(null);
    setExistingId(null);
    try {
      if (sourceId) {
        const destination = await api(`/api/accounts/${encodeURIComponent(sourceId)}/destination`);
        setMoving({ path, body: { ...destination, ...body }, to: destination.destinationId });
        return;
      }
      const result = await api(path, { method: "POST", body: JSON.stringify(body) });
      if (path === "/api/accounts" && typeof result.id === "string") setAdding(result.id);
      await reload();
    } catch (error) {
      // Another client changed this sign-in since the row was drawn: the row redraws, nothing was signed out.
      if ((error as { code?: string }).code === "login-changed") { await reload(); return; }
      const message = error instanceof Error ? error.message : "";
      // The destination lookup uses this path too. Only the sign-out request itself gets the sign-out sentences.
      const signingOut = !sourceId && path.includes("/sign-out");
      const refused = signingOut ? signOutRefusal((error as { code?: string }).code, accounts[0]!.displayName, t) : undefined;
      setError({ message: serverWords(error) === "No ready account can take over this profile"
        ? t("accounts.noDestination") : refused ?? (safeProviderText(message, accounts.map((account) => account.snapshot.account)) || (signingOut ? t("engines.signOutFailed") : t("engines.didntFinish"))),
        signInIds: ["Sign-in is already in progress", "Another sign-in for this engine is still running"].includes(serverWords(error)) ? signInIds : [] });
    }
    finally { setBusy(false); }
  };
  const addable = accounts.length < 8 && accounts.some(account => accountReady(account) || needsPaidPlan(account.snapshot));
  // Messages name an account the way its row does.
  const accountName = (id: string | null) => {
    const instance = state.instances.find((account) => account.instanceId === id);
    const engine = board?.engines.find((each) => each.accounts.some((account) => account.id === id));
    const named = engine?.accounts.find((account) => account.id === id);
    return (named?.nickname === null ? emailNames(engine, state.instances).get(named.id) : undefined)
      ?? named?.name ?? instance?.snapshot.account ?? instance?.displayName;
  };
  const existing = state.instances.find((account) => account.instanceId === existingId);
  const existingName = accountName(existingId);
  const add = addable && (computerOnly ? <span data-computer-only="">{t("connections.addOnComputer")}</span>
    : <button type="button" disabled={busy} onClick={() => void mutate("/api/accounts", { of: base, device })}
      className={STRONG_BUTTON}>{t("accounts.add")}</button>);
  return (
    <div data-engine-row={base} data-usage-engine="" data-usage-base={base} ref={drag.ref} onPointerDown={drag.onPointerDown} onKeyDown={drag.onKeyDown} className="min-w-0">
      <ConnectionRow mark={<ProviderBrandMark driverKind={accounts[0]!.driverKind} size={16} />}
        label={<><span className="min-w-0 truncate text-[14px] font-semibold text-ink">{accounts[0]!.displayName}</span>
          {update}</>} actions={add || undefined} />
      <AccountGroup label={accounts[0]!.displayName} terminal={terminal}>
        {ordered(shown, drag.orders[base], (account) => account.instanceId).map((account) => {
          const drain = account.drain;
          const hasDestination = accounts.some((other) => other !== account && accountReady(other));
          const main = (shown.length > 1 || hasDestination) && (account.accountMain ?? account.instanceId === base);
          return (
            <ConnectionAccount key={account.instanceId} reorder={shown.length > 1} account={account} label={account.snapshot.account || (account.displayName === accounts[0]!.displayName ? t("connections.connected") : account.displayName)} busy={busy} disabled={Boolean(main && !hasDestination && !drain)}
              removable={account.instanceId !== base || shown.some((other) => other !== account && !other.drain)}
              named={board?.engines.flatMap((engine) => engine.accounts).find((row) => row.id === account.instanceId)} emailName={emailed.get(account.instanceId)} revision={board?.revision ?? -1}
              reload={reload} signOut={() => void mutate(`/api/accounts/${encodeURIComponent(account.instanceId)}/sign-out`, drain ? { destinationId: drain.destinationId } : { login: shownLogin(account.snapshot) }, main && !drain ? account.instanceId : undefined)} />
          );
        })}
      </AccountGroup>
      {existing && <div role="status" className="mt-2 text-[12px] text-ink-secondary">
        <button type="button" data-existing-account="" className="max-w-full break-words text-left underline" onClick={(event) => {
          const list = event.currentTarget.closest("[data-settings-connections]") ?? event.currentTarget.closest("[data-engine-row]")?.parentElement;
          const row = [...list?.querySelectorAll<HTMLElement>("[data-connection-account]") ?? []]
            .find((row) => row.dataset.connectionAccount === existingId);
          row?.scrollIntoView?.({ block: "nearest" });
          row?.focus();
        }}>{t("accounts.alreadyAdded", { account: existingName ?? "" })}</button>
      </div>}
      {error && <div role="alert" className="mt-2 text-[12px] text-danger">{error.message}</div>}
      {drag.failed && <div className="mt-2"><OrderFailed retry={drag.retry} /></div>}
      {moveDialog.value && <ConfirmDialog closing={moveDialog.closing} title={t("accounts.moveTitle", { account: accountName(moveDialog.value.to) ?? "" })}
        confirmLabel={t("engines.signOut")} onCancel={() => setMoving(null)}
        onConfirm={() => { const { path, body } = moveDialog.value!; setMoving(null); void mutate(path, body); }} />}
    </div>
  );
}
