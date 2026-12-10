import { useEffect, useMemo, useState } from "react";
import { Menu } from "@base-ui/react/menu";
import { ChevronDown, LayoutGrid, List, Plus, Search, X } from "lucide-react";
import { ProjectCard, type ProjectCardData } from "./shared/ProjectCard.js";
import { type MediaTone } from "./shared/MediaPlaceholder.js";
import { createProject, type ApplicationProjection, type WorkspaceMode } from "./api.js";
import { Topbar } from "./Topbar.js";

export type ProjectsPageProps = {
  readonly app: ApplicationProjection;
  readonly locale: string;
  readonly onNavigate: (route: string) => void;
  readonly onRefresh: () => void;
};

type ProjectsSort = "all" | "recent" | "name";
type ProjectsView = "grid" | "list";

type ProjectEntry = ProjectCardData;

/** Placeholder shelf until the project list is wired up: same names the landing page shows, plus a few to fill two rows. */
function mockProjects(en: boolean): ProjectEntry[] {
  const t = (zh: string, enText: string) => (en ? enText : zh);
  return [
    { id: "project-1", name: "agent (copy)", age: t("5 个月前编辑", "Edited 5 months ago"), tone: "sky" },
    { id: "project-2", name: t("未命名", "Untitled"), age: t("7 个月前编辑", "Edited 7 months ago"), tone: "slate" },
    { id: "project-3", name: t("莫奈风格产品海报", "Monet-Style Product Poster"), age: t("9 个月前编辑", "Edited 9 months ago"), tone: "mist" },
    { id: "project-4", name: "Cinema Lab (copy)", age: t("10 个月前编辑", "Edited 10 months ago"), tone: "ember", count: t("1 个项目", "1 projects") },
    { id: "project-5", name: "New Vision (1209)", age: t("1 分钟前编辑", "Edited 1 minute ago"), tone: "moss" },
    { id: "project-6", name: t("产品发布切片", "Launch Cut"), age: t("2 个月前编辑", "Edited 2 months ago"), tone: "sand" },
    { id: "project-7", name: t("播客预告", "Podcast Trailer"), age: t("5 个月前编辑", "Edited 5 months ago"), tone: "sky" },
    { id: "project-8", name: t("街头采访 01", "Street Interview 01"), age: t("11 个月前编辑", "Edited 11 months ago"), tone: "slate" },
    { id: "project-9", name: "Agent Canvas Starter Tutorial", age: t("1 分钟前编辑", "Edited 1 minute ago"), tone: "mist", count: t("1 个项目", "1 projects") },
    { id: "project-10", name: t("未命名", "Untitled"), age: t("1 年前编辑", "Edited 1 year ago"), tone: "ember" },
  ];
}

function editedLabel(iso: string | undefined, en: boolean): string {
  const prefix = en ? "Edited " : "编辑于 ";
  if (!iso) return en ? "Edited recently" : "最近编辑";
  const minutes = Math.round((Date.now() - new Date(iso).getTime()) / 60_000);
  if (!Number.isFinite(minutes)) return en ? "Edited recently" : "最近编辑";
  const rtf = new Intl.RelativeTimeFormat(en ? "en" : "zh-CN", { numeric: "auto" });
  if (minutes < 60) return prefix + rtf.format(-Math.max(1, minutes), "minute");
  const hours = Math.round(minutes / 60);
  if (hours < 24) return prefix + rtf.format(-hours, "hour");
  const days = Math.round(hours / 24);
  if (days < 45) return prefix + rtf.format(-days, "day");
  const months = Math.round(days / 30);
  return prefix + rtf.format(-months, "month");
}

export function ProjectsPage(props: ProjectsPageProps) {
  const en = /^en(?:-|$)/i.test(props.locale);
  const tr = (zh: string, enText: string) => (en ? enText : zh);

  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<ProjectsSort>("all");
  const [view, setView] = useState<ProjectsView>("grid");

  // No dialog: the button makes the project outright and opens it on the timeline.
  const createMode: WorkspaceMode = "timeline";
  const [createBusy, setCreateBusy] = useState(false);

  // Real projects take over as soon as the app reports any; until then the shelf is a design placeholder.
  const cards = useMemo<ProjectEntry[]>(() => {
    const real = props.app.projects;
    if (real.length === 0) return mockProjects(en);
    return real.map((project) => ({
      id: project.id,
      name: project.name,
      age: editedLabel(project.lastOpenedAt, en),
      ...(project.pinned ? { count: en ? "1 projects" : "1 个项目" } : {}),
    }));
  }, [props.app.projects, en]);

  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const filtered = needle ? cards.filter((card) => card.name.toLowerCase().includes(needle)) : [...cards];
    if (sort === "name") filtered.sort((a, b) => a.name.localeCompare(b.name, en ? "en" : "zh-CN"));
    if (sort === "recent") filtered.reverse();
    return filtered;
  }, [cards, query, sort, en]);

  const openProject = (id: string) => {
    if (!props.app.projects.some((project) => project.id === id)) return;
    props.onNavigate(`/projects/${encodeURIComponent(id)}/timeline`);
  };

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && query) setQuery("");
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [query]);

  const handleCreate = async () => {
    if (createBusy) return;
    setCreateBusy(true);
    try {
      const created = await createProject({ name: tr("未命名项目", "Untitled project") });
      props.onRefresh();
      props.onNavigate(`/projects/${encodeURIComponent(created.id)}/${createMode}`);
    } catch {
      // Without a dialog there is nowhere to report this; the shelf stays as it was.
    } finally {
      setCreateBusy(false);
    }
  };

  const openCreate = () => void handleCreate();

  const sortLabel = sort === "recent" ? tr("最近编辑", "Last edited") : sort === "name" ? tr("名称", "Name") : tr("全部", "Show all");

  return (
    <div className="projects-shell">
      <Topbar
        surface="home"
        variant="solid"
        locale={props.locale}
        capabilities={props.app.capabilities}
        execution={props.app.execution}
        onNavigate={props.onNavigate}
      />

      <main className="projects-main">
        <header className="projects-head">
          <label className="projects-search">
              <Search size={14} strokeWidth={1.7} aria-hidden="true" />
              <input
                type="search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={tr("搜索", "Search")}
                aria-label={tr("搜索项目", "Search projects")}
              />
            {query && (
              <button type="button" className="projects-search-clear" onClick={() => setQuery("")} aria-label={tr("清除", "Clear")}>
                <X size={12} strokeWidth={2} aria-hidden="true" />
              </button>
            )}
          </label>

          <div className="projects-tools">
            <Menu.Root modal={false}>
              <Menu.Trigger className="projects-sort" aria-label={tr("排序", "Sort")}>
                <span>{sortLabel}</span>
                <ChevronDown size={12} strokeWidth={1.8} aria-hidden="true" />
              </Menu.Trigger>
              <Menu.Portal>
                <Menu.Positioner className="dropdown-positioner" sideOffset={6} align="end">
                  <Menu.Popup className="dropdown-content dropdown-menu projects-sort-menu" aria-label={tr("排序", "Sort")}>
                    {([
                      ["all", tr("全部", "Show all")],
                      ["recent", tr("最近编辑", "Last edited")],
                      ["name", tr("名称", "Name")],
                    ] as const).map(([id, label]) => (
                      <Menu.Item key={id} className="dropdown-item" onClick={() => setSort(id)}>
                        <span>{label}</span>
                      </Menu.Item>
                    ))}
                  </Menu.Popup>
                </Menu.Positioner>
              </Menu.Portal>
            </Menu.Root>

            <div className="projects-view" role="group" aria-label={tr("视图", "View")}>
              <button type="button" aria-pressed={view === "grid"} onClick={() => setView("grid")} aria-label={tr("网格", "Grid")}>
                <LayoutGrid size={15} strokeWidth={1.7} aria-hidden="true" />
              </button>
              <button type="button" aria-pressed={view === "list"} onClick={() => setView("list")} aria-label={tr("列表", "List")}>
                <List size={15} strokeWidth={1.7} aria-hidden="true" />
              </button>
            </div>

            <button type="button" className="projects-new" onClick={openCreate}>
              <Plus size={15} strokeWidth={2} aria-hidden="true" />
              <span>{tr("新建项目", "New Project")}</span>
            </button>
          </div>
        </header>

        {visible.length === 0 ? (
          <div className="projects-empty">
            <strong>{tr("没有找到匹配的项目", "No projects match")}</strong>
            <span>{tr("换个关键词试试。", "Try a different search term.")}</span>
          </div>
        ) : (
          <div className={`projects-grid${view === "list" ? " is-list" : ""}`}>
            {!query && (
              <button type="button" className="project-new-card" onClick={openCreate}>
                <span className="project-new-icon">
                  <Plus size={20} strokeWidth={1.6} aria-hidden="true" />
                </span>
                <span>{tr("新建项目", "New Project")}</span>
              </button>
            )}
            {visible.map((card) => (
              <ProjectCard key={card.id} project={card} onOpen={() => openProject(card.id)} />
            ))}
          </div>
        )}
      </main>

    </div>
  );
}
