import { resolvePackText } from "@hypit/project";
import {
  createContext, lazy, Suspense, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode,
} from "react";
import {
  fetchPacks,
  installHostPack,
  isPackAuthError,
  launchAccountLoginInNewTab,
  removeHostPack,
  subscribeApplicationEvents,
  type ApplicationProjection,
  type StudioPackStateEntry,
} from "../api.js";
import { useLocale } from "../shared/i18n.js";
import { Notice } from "../shared/Notice.js";
import { fetchMe } from "./api.js";
import { errorCode, errorText } from "./errors.js";
import { useCommunityT } from "./i18n.js";
import type { InstallOutcome, InstallRequest } from "./InstallPackDialog.js";
import type { SubmitOutcome, SubmitWork } from "./SubmitPackDialog.js";

const InstallPackDialog = lazy(() => import("./InstallPackDialog.js").then(module => ({ default: module.InstallPackDialog })));
const SubmitPackDialog = lazy(() => import("./SubmitPackDialog.js").then(module => ({ default: module.SubmitPackDialog })));
const EditProfileDialog = lazy(() => import("./EditProfileDialog.js").then(module => ({ default: module.EditProfileDialog })));
const RedeemCodeDialog = lazy(() => import("./RedeemCodeDialog.js").then(module => ({ default: module.RedeemCodeDialog })));

export type CommunityWindows = {
  readonly install: (request: InstallRequest) => void;
  /** Without a Pack ID it submits a new Pack. Opens the sign-in page first when nobody is signed in. */
  readonly submit: (packId?: string) => void;
  readonly editProfile: () => void;
  /** Opens the user's profile, for which an account without a username chooses one first, or one of the other own pages. */
  readonly openMyPage: (section?: "submissions" | "saved" | "following") => void;
  readonly redeem: () => void;
  readonly signIn: () => void;
  /** Reports changes made here that the community page has to read again. */
  readonly subscribe: (listener: () => void) => () => void;
};

const CommunityContext = createContext<CommunityWindows | undefined>(undefined);

export function useCommunityWindows(): CommunityWindows {
  const windows = useContext(CommunityContext);
  if (windows === undefined) throw new Error("The community windows are not available here.");
  return windows;
}

/** One window. It stays mounted while it closes, and a new session starts it from the beginning. */
type WindowState<Request> = {
  readonly session: number;
  readonly open: boolean;
  readonly request: Request;
};

type SubmitWindow = WindowState<{ readonly packId?: string }> & {
  readonly work?: SubmitWork | undefined;
  /** Its Pack is in review, so the form is not continued when it opens again. */
  readonly finished?: boolean;
};

type WindowNotice = {
  readonly id: number;
  readonly message: string;
  readonly kind: "success" | "error";
  readonly action?: { readonly label: string; readonly onClick: () => void };
};

/** Hosts the community windows for every page, so that a running submission survives moving between pages. */
export function CommunityProvider({ app, browsing, onNavigate, onRefresh, children }: {
  readonly app: ApplicationProjection;
  /** False inside a project, where notices about installed Packs would cover the editor. */
  readonly browsing: boolean;
  readonly onNavigate: (route: string) => void;
  readonly onRefresh: () => void | Promise<void>;
  readonly children: ReactNode;
}) {
  const t = useCommunityT();
  const { account } = app;
  const signedIn = account.status === "signed-in" || account.status === "needs-refresh";
  const [installing, setInstalling] = useState<WindowState<InstallRequest>>();
  /** The open window, and closed ones whose upload or check is still running. */
  const [submitting, setSubmitting] = useState<readonly SubmitWindow[]>([]);
  const [profile, setProfile] = useState<WindowState<{ readonly thenOpenPage: boolean }>>();
  const [redeeming, setRedeeming] = useState<WindowState<undefined>>();
  const [notice, setNotice] = useState<WindowNotice>();
  const sequence = useRef(0);
  const submitAfterSignIn = useRef<{ readonly packId?: string }>(undefined);
  const listeners = useRef(new Set<() => void>());

  const show = useCallback((message: string, kind: WindowNotice["kind"], action?: WindowNotice["action"]) => {
    sequence.current += 1;
    setNotice({ id: sequence.current, message, kind, ...(action === undefined ? {} : { action }) });
  }, []);
  useEffect(() => {
    if (notice === undefined) return;
    const timer = window.setTimeout(() => setNotice(undefined), notice.action !== undefined ? 12_000 : 4_000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const changed = useCallback(() => { for (const listener of listeners.current) listener(); }, []);
  const start = <Request,>(request: Request): WindowState<Request> => ({ session: ++sequence.current, open: true, request });
  const closed = <Request,>(state: WindowState<Request> | undefined) => (state === undefined ? undefined : { ...state, open: false });
  const changeSubmit = useCallback((session: number, change: Partial<SubmitWindow>) => {
    setSubmitting(windows => windows.map(entry => (entry.session === session ? { ...entry, ...change } : entry)));
  }, []);

  const signIn = useCallback(() => {
    void launchAccountLoginInNewTab().then(onRefresh, (error: unknown) => show(errorText(error, t), "error"));
  }, [onRefresh, show, t]);

  const openSubmit = useCallback((packId?: string) => {
    const next = start(packId === undefined ? {} : { packId });
    setSubmitting(windows => {
      // Opening the window again continues what was being filled in. A new Pack does not wait for the check of another.
      const unfinished = windows.find(entry => entry.finished !== true && entry.request.packId === packId
        && (packId !== undefined || entry.work !== "check"));
      if (unfinished !== undefined) return windows.map(entry => ({ ...entry, open: entry === unfinished }));
      return [...windows.filter(entry => entry.work !== undefined).map(entry => ({ ...entry, open: false })), next];
    });
  }, []);

  const signingIn = account.pendingLogin !== undefined;
  useEffect(() => {
    const pending = submitAfterSignIn.current;
    if (signedIn) {
      submitAfterSignIn.current = undefined;
      if (pending !== undefined) openSubmit(pending.packId);
    } else {
      // These belong to the account that was signed in.
      setSubmitting([]);
      setProfile(undefined);
      setRedeeming(undefined);
      if (!signingIn) submitAfterSignIn.current = undefined;
    }
  }, [signedIn, signingIn, openSubmit]);

  const openPage = useCallback((route: Readonly<Record<string, string>>) => {
    onNavigate(`/new-tab?${new URLSearchParams(route)}`);
  }, [onNavigate]);

  const windows = useMemo<CommunityWindows>(() => ({
    install: request => setInstalling(start(request)),
    submit: packId => {
      if (signedIn) {
        openSubmit(packId);
        return;
      }
      submitAfterSignIn.current = packId === undefined ? {} : { packId };
      signIn();
    },
    editProfile: () => {
      if (signedIn) setProfile(start({ thenOpenPage: false }));
      else signIn();
    },
    openMyPage: section => {
      if (section !== undefined) {
        openPage({ view: "me", section });
        return;
      }
      void fetchMe().then(({ handle }) => {
        if (handle === null) setProfile(start({ thenOpenPage: true }));
        else openPage({ view: "user", handle });
      }, (error: unknown) => {
        if (isPackAuthError(error)) signIn();
        else show(errorText(error, t), "error");
      });
    },
    redeem: () => setRedeeming(start(undefined)),
    signIn,
    subscribe: listener => {
      listeners.current.add(listener);
      return () => { listeners.current.delete(listener); };
    },
  }), [openSubmit, openPage, show, signIn, signedIn, t]);

  const finishInstall = (session: number, { title, project }: InstallOutcome) => {
    // It may have been closed, and another one opened, while the Pack was downloading.
    setInstalling(state => (state?.session === session ? { ...state, open: false } : state));
    changed();
    if (project === undefined) {
      show(t("notice.installed", { title }), "success");
      return;
    }
    void Promise.resolve(onRefresh()).then(() => onNavigate(`/projects/${encodeURIComponent(project.id)}/${project.mode}`));
  };

  const finishSubmit = (session: number, { title, status }: SubmitOutcome) => {
    if (status === "in-review") {
      changeSubmit(session, { open: false, finished: true });
      show(t("notice.submitted", { title }), "success");
      return;
    }
    show(t(status === "invalid" ? "notice.invalid" : "notice.notFinished", { title }), "error", {
      label: t("notice.view"),
      onClick: () => {
        setNotice(undefined);
        setSubmitting(windows => windows.map(entry => ({ ...entry, open: entry.session === session })));
      },
    });
  };

  const rawAvatarUrl = signedIn ? account.profile?.avatarUrl : undefined;

  return (
    <CommunityContext.Provider value={windows}>
      {children}
      {installing !== undefined && <Suspense fallback={null}>
        <InstallPackDialog key={installing.session} open={installing.open} request={installing.request} signedIn={signedIn}
          onClose={() => setInstalling(closed)} onSignIn={signIn} onDone={outcome => finishInstall(installing.session, outcome)}
          onFailed={message => show(message, "error")}/>
      </Suspense>}
      {submitting.length > 0 && <Suspense fallback={null}>
        {submitting.map(({ session, open, request }) => (
          <SubmitPackDialog key={session} open={open} projects={app.projects} {...(request.packId === undefined ? {} : { packId: request.packId })}
            onClose={() => changeSubmit(session, { open: false })} onChanged={changed} onWork={work => changeSubmit(session, { work })}
            onFinished={outcome => finishSubmit(session, outcome)}/>
        ))}
      </Suspense>}
      {profile !== undefined && <Suspense fallback={null}>
        <EditProfileDialog key={profile.session} open={profile.open}
          avatarUrl={rawAvatarUrl === undefined ? undefined : `/api/application/account/avatar?v=${encodeURIComponent(rawAvatarUrl)}`}
          onClose={() => setProfile(closed)}
          onSaved={({ handle }, isOpen) => {
            const { thenOpenPage } = profile.request;
            setProfile(closed);
            void Promise.resolve(onRefresh()).then(changed);
            if (isOpen && thenOpenPage && handle !== null) openPage({ view: "user", handle });
          }}/>
      </Suspense>}
      {redeeming !== undefined && <Suspense fallback={null}>
        <RedeemCodeDialog key={redeeming.session} open={redeeming.open} onClose={() => setRedeeming(closed)}
          onRedeemed={(packId, isOpen) => {
            setRedeeming(closed);
            changed();
            if (isOpen) openPage({ view: "pack", id: packId });
          }}/>
      </Suspense>}
      <Notice message={notice?.message} kind={notice?.kind ?? "status"} noticeKey={notice?.id} onClose={() => setNotice(undefined)}>
        {notice?.action !== undefined && (
          <button type="button" className="button primary" onClick={notice.action.onClick}>{notice.action.label}</button>
        )}
      </Notice>
      {browsing && <InstalledPackNotices onError={error => show(errorText(error, t), "error")} onLocked={packId => windows.install({ packId })}/>}
    </CommunityContext.Provider>
  );
}

const packEvents: ReadonlySet<string> = new Set(["packs.changed"]);
const dismissedKey = "hypit:pack-notices:v1";

function readDismissed(): readonly string[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(dismissedKey) ?? "[]");
    return Array.isArray(stored) ? stored.filter(entry => typeof entry === "string") : [];
  } catch {
    return [];
  }
}

const updateKey = (pack: StudioPackStateEntry) => `${pack.id}@${pack.latestVersion}`;
const removalKey = (pack: StudioPackStateEntry) => `${pack.id}:removed`;

function hasUpdate(pack: StudioPackStateEntry): boolean {
  // Packs that an earlier Hypit installed have no version.
  const { version = 0, latestVersion } = pack;
  return pack.state === "ready" && pack.removed !== true && latestVersion !== undefined
    && (latestVersion > version || (pack.versionRemoved === true && latestVersion !== version));
}

/** This account can no longer get a version, so there is no use in offering it again. */
const unavailableCodes: ReadonlySet<string | undefined> = new Set(["entitlement_required", "content_taken_down", "not_found"]);

/** Tells the user about new versions and removals of installed Packs, once for each version. */
function InstalledPackNotices({ onError, onLocked }: {
  readonly onError: (error: unknown) => void;
  /** Called with a Pack whose new version needs a subscription or a code. */
  readonly onLocked: (packId: string) => void;
}) {
  const t = useCommunityT();
  const locale = useLocale();
  const [packs, setPacks] = useState<readonly StudioPackStateEntry[]>([]);
  const [dismissed, setDismissed] = useState(readDismissed);
  const [working, setWorking] = useState<readonly string[]>([]);

  useEffect(() => {
    let latest = 0;
    const refresh = () => {
      const request = ++latest;
      void fetchPacks().then(next => { if (request === latest) setPacks(next); }, () => undefined);
    };
    refresh();
    const unsubscribe = subscribeApplicationEvents(refresh, { kinds: packEvents });
    return () => {
      latest = -1;
      unsubscribe();
    };
  }, []);

  const hidden = new Set([...dismissed, ...working]);
  const updates = packs.filter(pack => hasUpdate(pack) && !hidden.has(updateKey(pack)));
  const removals = packs.filter(pack => pack.state === "ready" && pack.removed === true && !hidden.has(removalKey(pack)));

  const dismiss = (keys: readonly string[]) => {
    const next = [...new Set([...readDismissed(), ...dismissed, ...keys])];
    setDismissed(next);
    try {
      localStorage.setItem(dismissedKey, JSON.stringify(next));
    } catch {
      // Without storage the notice returns with the next page.
    }
  };
  const latestDismiss = useRef(dismiss);
  latestDismiss.current = dismiss;
  /** Works through the Packs one by one. A Pack that fails is offered again when another attempt can help. */
  const run = async (
    targets: readonly StudioPackStateEntry[],
    key: (pack: StudioPackStateEntry) => string,
    operation: (pack: StudioPackStateEntry) => Promise<unknown>,
  ) => {
    const keys = targets.map(key);
    setWorking(current => [...current, ...keys]);
    for (const pack of targets) {
      await operation(pack).catch((error: unknown) => {
        if (unavailableCodes.has(errorCode(error))) latestDismiss.current([key(pack)]);
        if (errorCode(error) === "entitlement_required") onLocked(pack.id);
        else onError(error);
      });
    }
    setPacks(await fetchPacks().catch(() => packs));
    setWorking(current => current.filter(entry => !keys.includes(entry)));
  };
  const titleOf = (pack: StudioPackStateEntry) => resolvePackText(pack.title, locale) || pack.id;

  const update = updates[0];
  const removal = removals[0];
  return <>
    <Notice kind="status" noticeKey={updates.map(updateKey).join()} onClose={() => dismiss(updates.map(updateKey))}
      message={update === undefined ? undefined
        : updates.length > 1 ? t("notice.updates", { count: updates.length })
          : t(update.versionRemoved === true ? "notice.versionRemoved" : "notice.update", { title: titleOf(update) })}>
      <button type="button" className="button primary" onClick={() => void run(updates, updateKey, pack =>
        installHostPack({ packId: pack.id, version: pack.latestVersion!, force: true }))}>
        {t(updates.length > 1 ? "notice.updateAll" : "notice.updateAction")}
      </button>
    </Notice>
    <Notice kind="status" noticeKey={removals.map(removalKey).join()} onClose={() => dismiss(removals.map(removalKey))}
      message={removal === undefined ? undefined
        : removals.length > 1 ? t("notice.removals", { count: removals.length }) : t("notice.removed", { title: titleOf(removal) })}>
      <button type="button" className="button primary" onClick={() => void run(removals, removalKey, pack => removeHostPack(pack.id))}>
        {t(removals.length > 1 ? "notice.removeAll" : "notice.removeAction")}
      </button>
    </Notice>
  </>;
}
