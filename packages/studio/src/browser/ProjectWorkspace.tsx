import { Component, type ReactNode, lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { LoaderCircle } from "lucide-react";
import {
  ApplicationApiError,
  attachProductSession,
  getTabSurfaceId,
  launchAccountLoginInNewTab,
  publishSurfaceState,
  type ApplicationAccountProjection,
  type ApplicationPreviewQuality,
  type ApplicationPreviewTransport,
  type ApplicationProjection,
  type ApplicationTheme,
  type WorkspaceMode,
} from "./api.js";
import { useI18n } from "./shared/i18n.js";
import { Topbar } from "./Topbar.js";

const LazyCanvasWorkspace = lazy(() => import("./canvas/CanvasWorkspace.js"));
const LazyNleWorkspace = lazy(() => import("./nle/NleWorkspace.js"));

export type ProjectWorkspaceProps = {
  readonly app: ApplicationProjection;
  readonly themeSetting?: ApplicationTheme;
  readonly projectId: string;
  readonly mode: WorkspaceMode;
  readonly windowFocused: boolean;
  readonly onNavigate: (route: string) => void;
  readonly onRefresh: () => void | Promise<void>;
  readonly onSetTheme: (theme: ApplicationTheme) => void;
  readonly onSetPrerender: (enabled: boolean) => void;
  readonly onSetPreviewQuality: (quality: ApplicationPreviewQuality) => void;
  readonly onSetPreviewTransport: (transport: ApplicationPreviewTransport) => void;
};

type SessionSlot = {
  readonly projectId: string;
  readonly handle?: string;
  readonly connection?: number;
  readonly error?: string;
};

/** Only retry session re-attach when the Host is unreachable or transiently unavailable, never on 4xx or 500 internal errors. */
function isTransientAttachFailure(cause: unknown): boolean {
  if (!(cause instanceof ApplicationApiError)) return true;
  if (cause.category === "unavailable") return true;
  return cause.status === 429 || cause.status === 502 || cause.status === 503 || cause.status === 504;
}

function WorkspaceFailure({ message }: { readonly message: string }) {
  const { t } = useI18n();
  return (
    <div className="workspace-status-center" role="alert">
      <p className="studio-field-error">{message}</p>
      <button type="button" className="studio-btn-primary" onClick={() => window.location.reload()}>{t("app.retry")}</button>
    </div>
  );
}

// Keep project navigation available even when an editor fails during mount.
class WorkspaceBoundary extends Component<{ children: ReactNode }, { error?: string }> {
  override state: { error?: string } = {};
  static getDerivedStateFromError(cause: unknown) {
    return { error: cause instanceof Error ? cause.message : String(cause) };
  }
  override render() {
    return this.state.error === undefined ? this.props.children : <WorkspaceFailure message={this.state.error} />;
  }
}

function KeepAliveWorkspaceStage({
  projectId,
  surfaceId,
  mode,
  windowFocused,
  locale,
  account,
  localFilesystem,
  prerenderEnabled,
  onSetPrerender,
  previewQuality,
  onSetPreviewQuality,
  previewTransport,
  onSetPreviewTransport,
  onSignIn,
  onModeChange,
}: {
  readonly projectId: string;
  readonly surfaceId: string;
  readonly mode: WorkspaceMode;
  readonly windowFocused: boolean;
  readonly locale: string;
  readonly account: ApplicationAccountProjection;
  readonly localFilesystem: boolean;
  readonly prerenderEnabled: boolean;
  readonly onSetPrerender: (enabled: boolean) => void;
  readonly previewQuality: ApplicationPreviewQuality;
  readonly onSetPreviewQuality: (quality: ApplicationPreviewQuality) => void;
  readonly previewTransport: ApplicationPreviewTransport;
  readonly onSetPreviewTransport: (transport: ApplicationPreviewTransport) => void;
  readonly onSignIn?: () => void;
  readonly onModeChange: (nextMode: "timeline" | "comments") => void;
}) {
  const activeProduct: "canvas" | "nle" = mode === "canvas" ? "canvas" : "nle";
  const [visited, setVisited] = useState<{ readonly projectId: string; readonly canvas: boolean; readonly nle: boolean }>(() => ({
    projectId,
    canvas: activeProduct === "canvas",
    nle: activeProduct === "nle",
  }));
  const [canvasSlot, setCanvasSlot] = useState<SessionSlot>({ projectId });
  const [nleSlot, setNleSlot] = useState<SessionSlot>({ projectId });
  const [nleReconnect, setNleReconnect] = useState<{ readonly projectId: string; readonly count: number }>({ projectId, count: 0 });
  const [nleSubMode, setNleSubMode] = useState<"timeline" | "comments">(mode === "timeline" ? "timeline" : "comments");
  const prevProjectIdRef = useRef(projectId);
  const reconnectNle = useCallback(() => {
    setNleReconnect((prev) => ({ projectId, count: prev.projectId === projectId ? prev.count + 1 : 1 }));
  }, [projectId]);

  useEffect(() => {
    if (prevProjectIdRef.current !== projectId) {
      prevProjectIdRef.current = projectId;
      setNleSubMode(mode === "timeline" ? "timeline" : "comments");
      return;
    }
    if (mode === "timeline" || mode === "comments") setNleSubMode(mode);
  }, [projectId, mode]);

  useEffect(() => {
    setVisited((prev) => {
      if (prev.projectId !== projectId) {
        return { projectId, canvas: activeProduct === "canvas", nle: activeProduct === "nle" };
      }
      if (activeProduct === "canvas" && !prev.canvas) return { ...prev, canvas: true };
      if (activeProduct === "nle" && !prev.nle) return { ...prev, nle: true };
      return prev;
    });
  }, [projectId, activeProduct]);

  const canvasMounted = visited.projectId === projectId && visited.canvas;
  const nleMounted = visited.projectId === projectId && visited.nle;

  useEffect(() => {
    if (!canvasMounted) return;
    let alive = true;
    setCanvasSlot({ projectId });
    void attachProductSession({ projectId, product: "canvas", document: "canvas.json" })
      .then((session) => {
        if (!alive) return;
        setCanvasSlot({ projectId, handle: session.handle });
      })
      .catch((cause) => {
        if (!alive) return;
        setCanvasSlot({ projectId, error: cause instanceof Error ? cause.message : String(cause) });
      });
    return () => { alive = false; };
  }, [projectId, canvasMounted]);

  const nleReconnectCount = nleReconnect.projectId === projectId ? nleReconnect.count : 0;
  useEffect(() => {
    if (!nleMounted) return;
    let alive = true;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const isReconnect = nleReconnectCount > 0;
    if (!isReconnect) setNleSlot({ projectId });
    const attemptAttach = (delayMs: number) => {
      void attachProductSession({ projectId, product: "nle", document: "timeline.svml" })
        .then((session) => {
          if (!alive) return;
          setNleSlot({ projectId, handle: session.handle, connection: nleReconnectCount });
        })
        .catch((cause) => {
          if (!alive) return;
          if (isReconnect && isTransientAttachFailure(cause)) {
            retryTimer = setTimeout(() => {
              retryTimer = undefined;
              if (alive) attemptAttach(Math.min(4_000, delayMs * 2));
            }, delayMs);
            return;
          }
          setNleSlot({ projectId, error: cause instanceof Error ? cause.message : String(cause) });
        });
    };
    attemptAttach(500);
    return () => {
      alive = false;
      if (retryTimer !== undefined) clearTimeout(retryTimer);
    };
  }, [projectId, nleMounted, nleReconnectCount]);

  const activeHandle = activeProduct === "canvas"
    ? (canvasSlot.projectId === projectId ? canvasSlot.handle : undefined)
    : (nleSlot.projectId === projectId ? nleSlot.handle : undefined);

  useEffect(() => {
    if (activeHandle !== undefined) return;
    publishSurfaceState({
      route: `/projects/${encodeURIComponent(projectId)}/${mode}`,
      projectId,
      mode,
      focused: windowFocused,
    });
  }, [activeHandle, projectId, mode, windowFocused]);

  const renderSlot = (product: "canvas" | "nle", slot: SessionSlot, isActive: boolean) => {
    if (slot.projectId !== projectId) {
      return isActive ? (
        <div className="workspace-status-center" role="status">
          <LoaderCircle size={20} className="spin" />
        </div>
      ) : null;
    }
    if (slot.error) {
      return <WorkspaceFailure message={slot.error} />;
    }
    if (!slot.handle) {
      return (
        <div className="workspace-status-center" role="status">
          <LoaderCircle size={20} className="spin" />
        </div>
      );
    }
    const apiBase = `/sessions/${encodeURIComponent(slot.handle)}/`;
    return (
      <Suspense
        fallback={(
          <div className="workspace-status-center" role="status">
            <LoaderCircle size={20} className="spin" />
          </div>
        )}
      >
        {product === "canvas" ? (
          <LazyCanvasWorkspace
            key={`canvas:${projectId}:${slot.handle}`}
            projectId={projectId}
            apiBase={apiBase}
            locale={locale}
            manageDocumentTitle={false}
            active={isActive}
            windowFocused={windowFocused}
            account={account}
            {...(onSignIn === undefined ? {} : { onSignIn })}
          />
        ) : (
          <LazyNleWorkspace
            key={`nle:${projectId}:${slot.handle}`}
            connection={slot.connection ?? 0}
            projectId={projectId}
            localFilesystem={localFilesystem}
            prerenderEnabled={prerenderEnabled}
            onSetPrerender={onSetPrerender}
            previewQuality={previewQuality}
            onSetPreviewQuality={onSetPreviewQuality}
            previewTransport={previewTransport}
            onSetPreviewTransport={onSetPreviewTransport}
            apiBase={apiBase}
            surfaceId={surfaceId}
            mode={nleSubMode}
            onModeChange={onModeChange}
            onSessionExpired={reconnectNle}
            locale={locale}
            active={isActive}
            windowFocused={windowFocused}
          />
        )}
      </Suspense>
    );
  };

  return (
    <>
      {canvasMounted && (
        <div
          className="workspace-pane"
          data-product="canvas"
          data-active={activeProduct === "canvas" ? "true" : "false"}
          aria-hidden={activeProduct !== "canvas"}
        >
          {renderSlot("canvas", canvasSlot, activeProduct === "canvas")}
        </div>
      )}
      {nleMounted && (
        <div
          className="workspace-pane"
          data-product="nle"
          data-active={activeProduct === "nle" ? "true" : "false"}
          aria-hidden={activeProduct !== "nle"}
        >
          <WorkspaceBoundary key={projectId}>
            {renderSlot("nle", nleSlot, activeProduct === "nle")}
          </WorkspaceBoundary>
        </div>
      )}
    </>
  );
}

export function ProjectWorkspace(props: ProjectWorkspaceProps) {
  const { locale, t } = useI18n();
  const project = props.app.projects.find((item) => item.id === props.projectId);
  const [displayName, setDisplayName] = useState(project?.name ?? props.projectId);
  const [verifiedMissingId, setVerifiedMissingId] = useState<string>();
  const surfaceId = getTabSurfaceId();

  useEffect(() => {
    if (project !== undefined) {
      setVerifiedMissingId(undefined);
      return;
    }
    let alive = true;
    void Promise.resolve(props.onRefresh()).finally(() => {
      if (alive) setVerifiedMissingId(props.projectId);
    });
    return () => { alive = false; };
  }, [project, props.projectId, props.onRefresh]);

  useEffect(() => {
    if (project?.name) setDisplayName(project.name);
  }, [project?.name]);

  useEffect(() => {
    const modeLabel = props.mode === "canvas"
      ? t("nav.mode.canvas")
      : props.mode === "comments"
        ? t("nav.mode.comments")
        : t("nav.mode.timeline");
    document.title = `${displayName} / ${modeLabel} - Hypit`;
  }, [displayName, props.mode, t]);

  const handleModeChange = useCallback((nextMode: WorkspaceMode) => {
    if (nextMode === props.mode) return;
    props.onNavigate(`/projects/${encodeURIComponent(props.projectId)}/${nextMode}`);
  }, [props.mode, props.projectId, props.onNavigate]);

  const handleSignIn = useCallback(() => {
    void launchAccountLoginInNewTab()
      .then(() => {
        props.onRefresh();
      })
      .catch(() => {
        props.onNavigate("/settings");
      });
  }, [props.onRefresh, props.onNavigate]);

  useEffect(() => {
    if (project !== undefined) return;
    publishSurfaceState({
      route: `/projects/${encodeURIComponent(props.projectId)}/${props.mode}`,
      projectId: props.projectId,
      mode: props.mode,
      focused: props.windowFocused,
    });
  }, [project, props.projectId, props.mode, props.windowFocused]);

  if (!project) {
    const confirmedMissing = verifiedMissingId === props.projectId;
    return (
      <div className="workspace-shell">
        <Topbar
          surface="workspace"
          themeSetting={props.themeSetting ?? props.app.settings.theme}
          capabilities={props.app.capabilities}
          account={props.app.account}
          onNavigate={props.onNavigate}
          onRefresh={props.onRefresh}
          onSetTheme={props.onSetTheme}
          workspace={{
            projectId: props.projectId,
            projectName: confirmedMissing ? props.projectId : "",
            activeMode: props.mode,
            onModeChange: handleModeChange,
            onProjectRenamed: setDisplayName,
          }}
        />
        <div className="workspace-status-center" role="status">
          {confirmedMissing ? (
            <>
              <p className="studio-muted">{t("workspace.projectNotRegistered", { projectId: props.projectId })}</p>
              <button type="button" className="studio-btn-primary" onClick={() => props.onNavigate("/new-tab")}>
                {t("nav.home")}
              </button>
            </>
          ) : (
            <LoaderCircle size={20} className="spin" />
          )}
        </div>
      </div>
    );
  }

  return (
    <div className={`workspace-shell workspace-shell--${props.mode}`}>
      <Topbar
        surface="workspace"
        themeSetting={props.themeSetting ?? props.app.settings.theme}
        capabilities={props.app.capabilities}
        account={props.app.account}
        onNavigate={props.onNavigate}
        onRefresh={props.onRefresh}
        onSetTheme={props.onSetTheme}
        workspace={{
          projectId: props.projectId,
          projectName: displayName,
          activeMode: props.mode,
          onModeChange: handleModeChange,
          onProjectRenamed: (nextName) => {
            setDisplayName(nextName);
            props.onRefresh();
          },
        }}
      />
      <main className="workspace-stage">
        <KeepAliveWorkspaceStage
          projectId={props.projectId}
          surfaceId={surfaceId}
          mode={props.mode}
          windowFocused={props.windowFocused}
          locale={locale}
          account={props.app.account}
          localFilesystem={props.app.capabilities.localFilesystem}
          prerenderEnabled={props.app.settings.prerender}
          onSetPrerender={props.onSetPrerender}
          previewQuality={props.app.settings.previewQuality}
          onSetPreviewQuality={props.onSetPreviewQuality}
          previewTransport={props.app.settings.previewTransport}
          onSetPreviewTransport={props.onSetPreviewTransport}
          onSignIn={handleSignIn}
          onModeChange={handleModeChange}
        />
      </main>
    </div>
  );
}
