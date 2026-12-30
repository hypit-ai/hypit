import {
  createContext, lazy, Suspense, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode,
} from "react";
import {
  isPackAuthError,
  launchAccountLoginInNewTab,
  type ApplicationProjection,
} from "../api.js";
import { Notice } from "../shared/Notice.js";
import { fetchMe } from "./api.js";
import { errorText } from "./errors.js";
import { useCommunityT } from "./i18n.js";
import type { SubmitOutcome, SubmitWork } from "./SubmitPackDialog.js";
import type { UsePackRequest } from "./UsePackDialog.js";

const SubmitPackDialog = lazy(() => import("./SubmitPackDialog.js").then(module => ({ default: module.SubmitPackDialog })));
const EditProfileDialog = lazy(() => import("./EditProfileDialog.js").then(module => ({ default: module.EditProfileDialog })));
const UsePackDialog = lazy(() => import("./UsePackDialog.js").then(module => ({ default: module.UsePackDialog })));
const RedeemCodeDialog = lazy(() => import("./RedeemCodeDialog.js").then(module => ({ default: module.RedeemCodeDialog })));

export type CommunityWindows = {
  /** Makes a project from a Pack. */
  readonly use: (request: UsePackRequest) => void;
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
export function CommunityProvider({ app, onNavigate, onRefresh, children }: {
  readonly app: ApplicationProjection;
  readonly onNavigate: (route: string) => void;
  readonly onRefresh: () => void | Promise<void>;
  readonly children: ReactNode;
}) {
  const t = useCommunityT();
  const { account } = app;
  const signedIn = account.status === "signed-in" || account.status === "needs-refresh";
  const [using, setUsing] = useState<WindowState<UsePackRequest>>();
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
    use: request => setUsing(start(request)),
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

  const finishUse = (session: number, project: { readonly id: string; readonly mode: string }) => {
    setUsing(state => (state?.session === session ? { ...state, open: false } : state));
    // The number of installations is part of what the page shows.
    changed();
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
      {using !== undefined && <Suspense fallback={null}>
        <UsePackDialog key={using.session} open={using.open} request={using.request} signedIn={signedIn}
          onClose={() => setUsing(closed)} onSignIn={signIn} onDone={project => finishUse(using.session, project)}
          onLeft={onRefresh} onFailed={message => show(message, "error")}/>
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
    </CommunityContext.Provider>
  );
}
