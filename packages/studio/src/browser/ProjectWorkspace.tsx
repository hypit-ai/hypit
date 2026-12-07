import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import { LoaderCircle } from "lucide-react";
import {
  attachProductSession,
  focusProductSession,
  getTabSurfaceId,
  type ApplicationProjection,
  type ApplicationTheme,
  type WorkspaceMode,
} from "./api.js";
import { Topbar } from "./Topbar.js";

const LazyCanvasWorkspace = lazy(() => import("./canvas/CanvasWorkspace.js"));
const LazyNleWorkspace = lazy(() => import("./nle/NleWorkspace.js"));

export type ProjectWorkspaceProps = {
  readonly app: ApplicationProjection;
  readonly projectId: string;
  readonly mode: WorkspaceMode;
  readonly locale: string;
  readonly onNavigate: (route: string) => void;
  readonly onRefresh: () => void;
  readonly onSetTheme: (theme: ApplicationTheme) => void;
  readonly onSetLocale: (locale: string) => void;
};

function AttachedProductSurface({
  projectId,
  surfaceId,
  mode,
  locale,
  onModeChange,
}: {
  readonly projectId: string;
  readonly surfaceId: string;
  readonly mode: WorkspaceMode;
  readonly locale: string;
  readonly onModeChange: (nextMode: "timeline" | "comments") => void;
}) {
  const product: "canvas" | "nle" = mode === "canvas" ? "canvas" : "nle";
  const document = mode === "canvas" ? "canvas.json" : "timeline.svml";
  const [attached, setAttached] = useState<{ readonly handle: string; readonly product: "canvas" | "nle" }>();
  const [error, setError] = useState<string>();

  useEffect(() => {
    let active = true;
    setError(undefined);
    setAttached(undefined);
    void attachProductSession({ projectId, product, document })
      .then((session) => {
        if (!active) return;
        setAttached({ handle: session.handle, product });
        void focusProductSession(session.handle).catch(() => undefined);
      })
      .catch((cause) => {
        if (!active) return;
        setError(cause instanceof Error ? cause.message : String(cause));
      });
    return () => {
      active = false;
    };
  }, [projectId, product, document]);

  if (error) {
    return (
      <div className="workspace-status-center">
        <p className="studio-field-error">{error}</p>
      </div>
    );
  }
  if (!attached || attached.product !== product) {
    return (
      <div className="workspace-status-center" role="status">
        <LoaderCircle size={20} className="spin" />
      </div>
    );
  }
  const apiBase = `/sessions/${encodeURIComponent(attached.handle)}/`;
  return (
    <Suspense
      fallback={(
        <div className="workspace-status-center" role="status">
          <LoaderCircle size={20} className="spin" />
        </div>
      )}
    >
      {mode === "canvas" ? (
        <LazyCanvasWorkspace
          apiBase={apiBase}
          locale={locale}
          manageDocumentTitle={false}
        />
      ) : (
        <LazyNleWorkspace
          apiBase={apiBase}
          surfaceId={surfaceId}
          mode={mode}
          onModeChange={onModeChange}
          locale={locale}
        />
      )}
    </Suspense>
  );
}

export function ProjectWorkspace(props: ProjectWorkspaceProps) {
  const project = props.app.projects.find((item) => item.id === props.projectId);
  const [displayName, setDisplayName] = useState(project?.name ?? props.projectId);
  const surfaceId = getTabSurfaceId();

  useEffect(() => {
    if (project?.name) setDisplayName(project.name);
  }, [project?.name]);

  useEffect(() => {
    const modeLabel = props.mode === "canvas" ? "Canvas" : props.mode === "comments" ? "Comments" : "Timeline";
    document.title = `${displayName} · ${modeLabel} — Hypit`;
  }, [displayName, props.mode]);

  const handleModeChange = useCallback((nextMode: WorkspaceMode) => {
    if (nextMode === props.mode) return;
    props.onNavigate(`/projects/${encodeURIComponent(props.projectId)}/${nextMode}`);
  }, [props.mode, props.projectId, props.onNavigate]);

  if (!project) {
    return (
      <div className="workspace-shell">
        <Topbar
          surface="workspace"
          variant="solid"
          themeSetting={props.app.settings.theme}
          locale={props.locale}
          capabilities={props.app.capabilities}
          execution={props.app.execution}
          onNavigate={props.onNavigate}
          onSetTheme={props.onSetTheme}
          onSetLocale={props.onSetLocale}
          workspace={{
            projectId: props.projectId,
            projectName: props.projectId,
            activeMode: props.mode,
            onModeChange: handleModeChange,
            onProjectRenamed: setDisplayName,
          }}
        />
        <div className="workspace-status-center">
          <p className="studio-muted">Project “{props.projectId}” is not registered.</p>
          <button type="button" className="studio-btn-primary" onClick={() => props.onNavigate("/new-tab")}>
            Back to Home
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className={`workspace-shell workspace-shell--${props.mode}`}>
      <Topbar
        surface="workspace"
        variant={props.mode === "canvas" ? "floating" : "solid"}
        themeSetting={props.app.settings.theme}
        locale={props.locale}
        capabilities={props.app.capabilities}
        execution={props.app.execution}
        onNavigate={props.onNavigate}
        onSetTheme={props.onSetTheme}
        onSetLocale={props.onSetLocale}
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
        <AttachedProductSurface
          projectId={props.projectId}
          surfaceId={surfaceId}
          mode={props.mode}
          locale={props.locale}
          onModeChange={handleModeChange}
        />
      </main>
    </div>
  );
}
