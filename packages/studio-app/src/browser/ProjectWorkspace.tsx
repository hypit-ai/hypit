import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import { LoaderCircle } from "lucide-react";
import {
  attachProductSession,
  focusProductSession,
  getTabSurfaceId,
  type ApplicationProjection,
  type WorkspaceMode,
} from "./api.js";
import { Topbar } from "./Topbar.js";

const LazyCanvasWorkspace = lazy(() => import("@hypit/canvas-studio/browser"));
const LazyNleWorkspace = lazy(() => import("@hypit/nle-studio/browser"));

export type ProjectWorkspaceProps = {
  readonly app: ApplicationProjection;
  readonly projectId: string;
  readonly mode: WorkspaceMode;
  readonly resolvedTheme: "light" | "dark";
  readonly locale: string;
  readonly onNavigate: (route: string) => void;
  readonly onRefresh: () => void;
  readonly onToggleTheme: () => void;
  readonly onToggleLocale: () => void;
};

function NativeTimelineSurface({
  projectId,
  surfaceId,
  mode,
  locale,
  onModeChange,
  onRegisterExport,
}: {
  readonly projectId: string;
  readonly surfaceId: string;
  readonly mode: "timeline" | "comments";
  readonly locale: string;
  readonly onModeChange: (nextMode: "timeline" | "comments") => void;
  readonly onRegisterExport: (trigger: (() => void) | undefined) => void;
}) {
  const [sessionHandle, setSessionHandle] = useState<string>();
  const [error, setError] = useState<string>();

  useEffect(() => {
    let active = true;
    setError(undefined);
    setSessionHandle(undefined);
    void attachProductSession({ projectId, product: "nle", document: "timeline.svml" })
      .then((attached) => {
        if (!active) return;
        setSessionHandle(attached.handle);
        void focusProductSession(attached.handle).catch(() => undefined);
      })
      .catch((cause) => {
        if (!active) return;
        setError(cause instanceof Error ? cause.message : String(cause));
      });
    return () => {
      active = false;
      onRegisterExport(undefined);
    };
  }, [projectId, onRegisterExport]);

  if (error) {
    return (
      <div className="workspace-status-center">
        <p className="studio-field-error">{error}</p>
      </div>
    );
  }
  if (!sessionHandle) {
    return (
      <div className="workspace-status-center" role="status">
        <LoaderCircle size={20} className="spin" />
      </div>
    );
  }
  return (
    <Suspense
      fallback={(
        <div className="workspace-status-center" role="status">
          <LoaderCircle size={20} className="spin" />
        </div>
      )}
    >
      <LazyNleWorkspace
        apiBase={`/sessions/${encodeURIComponent(sessionHandle)}/`}
        surfaceId={surfaceId}
        mode={mode}
        onModeChange={onModeChange}
        locale={locale}
        onRegisterExport={onRegisterExport}
      />
    </Suspense>
  );
}

export function ProjectWorkspace(props: ProjectWorkspaceProps) {
  const project = props.app.projects.find((item) => item.id === props.projectId);
  const [displayName, setDisplayName] = useState(project?.name ?? props.projectId);
  const [exportTrigger, setExportTrigger] = useState<(() => void) | undefined>(undefined);
  const surfaceId = getTabSurfaceId();

  useEffect(() => {
    if (project?.name) setDisplayName(project.name);
  }, [project?.name]);

  useEffect(() => {
    const modeLabel = props.mode === "canvas" ? "Canvas" : props.mode === "comments" ? "Comments" : "Timeline";
    document.title = `${displayName} · ${modeLabel} — Hypit`;
  }, [displayName, props.mode]);

  const registerExport = useCallback((fn: (() => void) | undefined) => {
    setExportTrigger(() => fn);
  }, []);

  const handleModeChange = useCallback((nextMode: WorkspaceMode) => {
    if (nextMode === props.mode) return;
    props.onNavigate(`/projects/${encodeURIComponent(props.projectId)}/${nextMode}`);
  }, [props.mode, props.projectId, props.onNavigate]);

  if (!project) {
    return (
      <div className="workspace-shell">
        <Topbar
          variant="solid"
          projectId={props.projectId}
          projectName={props.projectId}
          activeMode={props.mode}
          resolvedTheme={props.resolvedTheme}
          themeSetting={props.app.settings.theme}
          locale={props.locale}
          capabilities={props.app.capabilities}
          execution={props.app.execution}
          onNavigate={props.onNavigate}
          onModeChange={handleModeChange}
          onToggleTheme={props.onToggleTheme}
          onToggleLocale={props.onToggleLocale}
          onProjectRenamed={setDisplayName}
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
        variant={props.mode === "canvas" ? "floating" : "solid"}
        projectId={props.projectId}
        projectName={displayName}
        activeMode={props.mode}
        resolvedTheme={props.resolvedTheme}
        themeSetting={props.app.settings.theme}
        locale={props.locale}
        capabilities={props.app.capabilities}
        execution={props.app.execution}
        onNavigate={props.onNavigate}
        onModeChange={handleModeChange}
        onToggleTheme={props.onToggleTheme}
        onToggleLocale={props.onToggleLocale}
        onProjectRenamed={(nextName) => {
          setDisplayName(nextName);
          props.onRefresh();
        }}
        onExport={props.mode === "canvas" ? undefined : exportTrigger}
      />
      <main className="workspace-stage">
        {props.mode === "canvas" ? (
          <Suspense
            fallback={(
              <div className="workspace-status-center" role="status">
                <LoaderCircle size={20} className="spin" />
              </div>
            )}
          >
            <LazyCanvasWorkspace
              apiBase={`/api/projects/${encodeURIComponent(props.projectId)}/canvas/`}
              surfaceId={surfaceId}
              locale={props.locale}
              manageDocumentTitle={false}
            />
          </Suspense>
        ) : (
          <NativeTimelineSurface
            projectId={props.projectId}
            surfaceId={surfaceId}
            mode={props.mode}
            locale={props.locale}
            onModeChange={handleModeChange}
            onRegisterExport={registerExport}
          />
        )}
      </main>
    </div>
  );
}
