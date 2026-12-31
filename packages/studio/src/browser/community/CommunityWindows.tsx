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
import type { UsePackRequest } from "./UsePackDialog.js";

const EditProfileDialog = lazy(() => import("./EditProfileDialog.js").then(module => ({ default: module.EditProfileDialog })));
const UsePackDialog = lazy(() => import("./UsePackDialog.js").then(module => ({ default: module.UsePackDialog })));
const RedeemCodeDialog = lazy(() => import("./RedeemCodeDialog.js").then(module => ({ default: module.RedeemCodeDialog })));

export type CommunityWindows = {
  /** Makes a project from a Pack. */
  readonly use: (request: UsePackRequest) => void;
  readonly editProfile: () => void;
  /** Opens the profile of the user. An account without a username chooses one first. */
  readonly openMyPage: () => void;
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

type WindowNotice = {
  readonly id: number;
  readonly message: string;
};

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
  const [profile, setProfile] = useState<WindowState<{ readonly thenOpenPage: boolean }>>();
  const [redeeming, setRedeeming] = useState<WindowState<undefined>>();
  const [notice, setNotice] = useState<WindowNotice>();
  const sequence = useRef(0);
  const listeners = useRef(new Set<() => void>());

  const showError = useCallback((message: string) => {
    setNotice({ id: ++sequence.current, message });
  }, []);
  useEffect(() => {
    if (notice === undefined) return;
    const timer = window.setTimeout(() => setNotice(undefined), 4_000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const changed = useCallback(() => { for (const listener of listeners.current) listener(); }, []);
  const start = <Request,>(request: Request): WindowState<Request> => ({ session: ++sequence.current, open: true, request });
  const closed = <Request,>(state: WindowState<Request> | undefined) => (state === undefined ? undefined : { ...state, open: false });
  const signIn = useCallback(() => {
    void launchAccountLoginInNewTab().then(onRefresh, (error: unknown) => showError(errorText(error, t)));
  }, [onRefresh, showError, t]);

  useEffect(() => {
    if (!signedIn) {
      setProfile(undefined);
      setRedeeming(undefined);
    }
  }, [signedIn]);

  const openPage = useCallback((route: Readonly<Record<string, string>>) => {
    onNavigate(`/new-tab?${new URLSearchParams(route)}`);
  }, [onNavigate]);

  const windows = useMemo<CommunityWindows>(() => ({
    use: request => setUsing(start(request)),
    editProfile: () => {
      if (signedIn) setProfile(start({ thenOpenPage: false }));
      else signIn();
    },
    openMyPage: () => {
      void fetchMe().then(({ handle }) => {
        if (handle === null) setProfile(start({ thenOpenPage: true }));
        else openPage({ view: "user", handle });
      }, (error: unknown) => {
        if (isPackAuthError(error)) signIn();
        else showError(errorText(error, t));
      });
    },
    redeem: () => setRedeeming(start(undefined)),
    signIn,
    subscribe: listener => {
      listeners.current.add(listener);
      return () => { listeners.current.delete(listener); };
    },
  }), [openPage, showError, signIn, signedIn, t]);

  const finishUse = (session: number, project: { readonly id: string; readonly mode: string }) => {
    setUsing(state => (state?.session === session ? { ...state, open: false } : state));
    // The number of installations is part of what the page shows.
    changed();
    void Promise.resolve(onRefresh()).then(() => onNavigate(`/projects/${encodeURIComponent(project.id)}/${project.mode}`));
  };

  const rawAvatarUrl = signedIn ? account.profile?.avatarUrl : undefined;

  return (
    <CommunityContext.Provider value={windows}>
      {children}
      {using !== undefined && <Suspense fallback={null}>
        <UsePackDialog key={using.session} open={using.open} request={using.request} signedIn={signedIn}
          onClose={() => setUsing(closed)} onSignIn={signIn} onDone={project => finishUse(using.session, project)}
          onLeft={onRefresh} onFailed={showError}/>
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
      <Notice message={notice?.message} noticeKey={notice?.id} onClose={() => setNotice(undefined)}/>
    </CommunityContext.Provider>
  );
}
