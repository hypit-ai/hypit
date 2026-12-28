import { Menu } from "@base-ui/react/menu";
import { Popover } from "@base-ui/react/popover";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Check, ChevronDown, Monitor, ChevronsLeft, ChevronsRight, ExternalLink, FolderKanban, LogIn, Moon, RefreshCw, Settings, Sun } from "lucide-react";
import {
  cancelAccountLogin,
  completeAccountLogin,
  launchAccountLoginInNewTab,
  refreshAccount,
  renameProjectManifest,
  shouldInterceptLinkClick,
  type ApplicationAccountProjection,
  type ApplicationCapabilities,
  type ApplicationTheme,
  type WorkspaceMode,
} from "./api.js";
import type { DiscoverTab } from "./discover-bridge.js";
import { HypitBrandMark, HypitGuestAvatar } from "./brand.js";
import { COMMUNITY_LINKS } from "./shared/community.js";
import { useI18n, type StudioMessageKey } from "./shared/i18n.js";
import { LanguageMenu } from "./shared/LanguageMenu.js";
import { Notice } from "./shared/Notice.js";
import { useSurfaceBridge } from "./surface-bridge.js";

export type TopbarHomeProps = {
  readonly tabs: readonly DiscoverTab[];
  readonly activeTab: string | null;
  readonly onSelectTab: (tab: string | null) => void;
};

export type TopbarWorkspaceProps = {
  readonly projectId: string;
  readonly projectName: string;
  readonly activeMode: WorkspaceMode;
  readonly onModeChange: (mode: WorkspaceMode) => void;
  readonly onProjectRenamed: (nextName: string) => void;
};

export type TopbarProps = {
  readonly surface: "home" | "projects" | "workspace" | "settings";
  readonly themeSetting: ApplicationTheme;
  readonly capabilities: ApplicationCapabilities;
  readonly account: ApplicationAccountProjection;
  readonly onNavigate: (route: string) => void;
  readonly onRefresh?: () => void | Promise<void>;
  readonly onSetTheme: (theme: ApplicationTheme) => void;
  readonly home?: TopbarHomeProps;
  readonly workspace?: TopbarWorkspaceProps;
  /** Notified whenever a Topbar popover/menu opens or closes (used to let clicks over iframes dismiss overlays). */
  readonly onOverlayOpenChange?: (open: boolean) => void;
  /** Optional override when clicking the brand logo (e.g. retrying Discover after connectivity returns). */
  readonly onHomeClick?: () => void;
};

// Each step releases space for the full, localized Discover row before it starts scrolling.
const browsingLayouts = ["wide", "tight", "preferences", "projects", "account"] as const;
const workspaceLayouts = ["wide", "projects", "account", "compact"] as const;
type BrowsingLayout = typeof browsingLayouts[number];
type WorkspaceLayout = typeof workspaceLayouts[number];
type TopbarLayout = BrowsingLayout | WorkspaceLayout;

function useTopbarLayout(
  surface: TopbarProps["surface"],
  tabs: TopbarHomeProps["tabs"] | undefined,
  projectName: string | undefined,
  renaming: boolean,
  embedded: boolean,
) {
  const ref = useRef<HTMLElement>(null);
  const [layout, setLayout] = useState<TopbarLayout>("wide");
  useLayoutEffect(() => {
    const bar = ref.current;
    if (!bar) return;
    if (surface === "workspace") {
      if (renaming) return;
      const left = bar.querySelector<HTMLElement>(".studio-topbar-left");
      const brand = bar.querySelector<HTMLElement>(".studio-brand-link");
      const center = bar.querySelector<HTMLElement>(".studio-mode-tabs");
      const account = bar.querySelector<HTMLElement>(".studio-avatar-btn");
      const titleBtn = bar.querySelector<HTMLElement>(".studio-project-title");
      const titleText = bar.querySelector<HTMLElement>(".studio-project-title-text");
      if (!left || !brand || !center || !account) return;
      const measure = () => {
        const style = getComputedStyle(bar);
        const colGap = parseFloat(style.columnGap) || 0;
        const available = bar.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - 2 * colGap;
        const leftGap = parseFloat(getComputedStyle(left).columnGap) || 0;
        const titleMaxW = parseFloat(style.getPropertyValue("--ws-title-max")) || 280;
        let titleW = 0;
        if (titleBtn && titleText) {
          const titleStyle = getComputedStyle(titleBtn);
          const padX = (parseFloat(titleStyle.paddingLeft) || 0) + (parseFloat(titleStyle.paddingRight) || 0);
          titleW = Math.min(Math.ceil(titleText.scrollWidth + padX), titleMaxW);
        }
        const leftW = Math.ceil(brand.offsetWidth + (titleW > 0 ? leftGap + titleW : 0));
        const centerW = Math.ceil(center.offsetWidth);
        const room = available - leftW - centerW;

        const icon = parseFloat(style.getPropertyValue("--ws-icon")) || 30;
        const iconGap = parseFloat(style.getPropertyValue("--ws-icon-gap")) || 4;
        const personalGap = parseFloat(style.getPropertyValue("--ws-personal-gap")) || 8;
        const groupGap = parseFloat(style.getPropertyValue("--ws-group-gap")) || 20;
        const avatarW = Math.ceil(account.offsetWidth);
        const rightAccount = avatarW + 2;
        const rightProjects = icon + personalGap + avatarW + 4;
        const rightWide = embedded ? rightProjects : (2 * icon + iconGap) + groupGap + rightProjects;
        const costs = [rightWide, rightProjects, rightAccount];

        setLayout(previous => {
          const current = workspaceLayouts.indexOf(previous as WorkspaceLayout);
          const safeCurrent = current === -1 ? 0 : current;
          const next = costs.findIndex((cost, index) => room >= cost + (index < safeCurrent ? 24 : 0));
          return next === -1 ? "compact" : workspaceLayouts[next]!;
        });
      };
      measure();
      const observer = new ResizeObserver(measure);
      for (const node of [bar, brand, center, account, titleBtn]) if (node) observer.observe(node);
      let cancelled = false;
      void document.fonts?.ready.then(() => { if (!cancelled) measure(); });
      return () => {
        cancelled = true;
        observer.disconnect();
      };
    }

    const brand = bar.querySelector<HTMLElement>(".studio-brand-link")!;
    const account = bar.querySelector<HTMLElement>(".studio-avatar-btn")!;
    const nav = bar.querySelector<HTMLElement>(".home-nav");
    const items = bar.querySelector<HTMLElement>(".home-nav-items, .studio-topbar-crumb");
    const measure = () => {
      const style = getComputedStyle(bar);
      const available = bar.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
        - parseFloat(style.columnGap) - brand.offsetWidth - account.offsetWidth;
      const content = items ? items.offsetWidth + parseFloat(getComputedStyle(brand.parentElement!).columnGap)
        + (nav ? parseFloat(getComputedStyle(nav).marginLeft) : 0) : 0;
      const room = available - content;
      // Five equal chrome buttons, four intra-group gaps and one double-width group gap.
      const icon = parseFloat(style.getPropertyValue("--browse-icon"));
      const gap = parseFloat(style.getPropertyValue("--browse-gap"));
      const tight = parseFloat(style.getPropertyValue("--browse-tight"));
      const costs = embedded
        ? [3 * icon + 4 * gap, 3 * icon + 4 * tight, icon + tight, icon + tight, 0]
        : [5 * icon + 6 * gap, 5 * icon + 6 * tight, 3 * icon + 4 * tight, icon + tight, 0];
      setLayout(previous => {
        const current = browsingLayouts.indexOf(previous as BrowsingLayout);
        const safeCurrent = current === -1 ? 0 : current;
        const next = costs.findIndex((cost, index) => room >= cost + (index < safeCurrent ? 24 : 0));
        return browsingLayouts[next] ?? "account";
      });
    };
    measure();
    const observer = new ResizeObserver(measure);
    for (const node of [bar, brand, account, items]) if (node) observer.observe(node);
    return () => observer.disconnect();
  }, [surface, tabs, projectName, renaming, embedded]);
  const safeLayout: TopbarLayout = surface === "workspace"
    ? (workspaceLayouts.includes(layout as WorkspaceLayout) ? layout : "wide")
    : (layout === "compact" ? "account" : layout);
  return { ref, layout: safeLayout };
}

function ThemeMenu({ themeSetting, onSetTheme }: Pick<TopbarProps, "themeSetting" | "onSetTheme">) {
  const { t } = useI18n();
  const options = [
    { id: "light", label: t("theme.light"), Icon: Sun },
    { id: "dark", label: t("theme.dark"), Icon: Moon },
    { id: "system", label: t("theme.system"), Icon: Monitor },
  ] as const;
  const current = options.find(option => option.id === themeSetting)!;
  return (
    <Menu.Root>
      <Menu.Trigger className="dropdown-item">
        <current.Icon size={15} strokeWidth={1.75} aria-hidden="true" />
        <span>{t("settings.theme.title")}</span>
        <span className="account-menu-value">{current.label}</span>
        <ChevronDown size={13} strokeWidth={1.75} aria-hidden="true" />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner className="dropdown-positioner" align="end" sideOffset={4}>
          <Menu.Popup className="dropdown-content dropdown-list" aria-label={t("settings.theme.title")}>
            {options.map(({ id, label, Icon }) => (
              <Menu.Item key={id} className="dropdown-item" data-selected={id === themeSetting || undefined} onClick={() => onSetTheme(id)}>
                <Icon size={15} />{label}
                {id === themeSetting && <Check size={14} className="dropdown-item-check" />}
              </Menu.Item>
            ))}
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}

function HomeFormatNav({
  tabs,
  activeTab,
  onSelectTab,
  onOpenChange,
}: {
  readonly onOpenChange: (open: boolean) => void;
  readonly tabs: readonly DiscoverTab[];
  readonly activeTab: string | null;
  readonly onSelectTab: (tab: string | null) => void;
}) {
  const { t } = useI18n();
  const scrollRef = useRef<HTMLElement>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  useEffect(() => {
    onOpenChange(pickerOpen);
    return () => onOpenChange(false);
  }, [pickerOpen, onOpenChange]);
  const [navScroll, setNavScroll] = useState({ left: false, right: false });

  const syncNavScroll = useCallback(() => {
    const row = scrollRef.current;
    if (!row) return;
    const left = row.scrollLeft > 4;
    const right = row.scrollLeft + row.clientWidth < row.scrollWidth - 4;
    setNavScroll((prev) => (prev.left === left && prev.right === right ? prev : { left, right }));
  }, []);

  useEffect(() => {
    const row = scrollRef.current;
    if (!row) return;
    syncNavScroll();
    row.addEventListener("scroll", syncNavScroll, { passive: true });
    const observer = new ResizeObserver(() => {
      syncNavScroll();
      if (getComputedStyle(row).visibility === "hidden") return;
      setPickerOpen(false);
      row.querySelector<HTMLElement>('[aria-current="page"]')?.scrollIntoView({
        block: "nearest", inline: "nearest", behavior: "instant",
      });
    });
    observer.observe(row);
    void document.fonts?.ready.then(() => syncNavScroll());
    return () => {
      row.removeEventListener("scroll", syncNavScroll);
      observer.disconnect();
    };
  }, [syncNavScroll, tabs, activeTab]);

  const scrollNav = (direction: -1 | 1) => {
    const row = scrollRef.current;
    if (!row) return;
    row.scrollBy({ left: direction * Math.round(row.clientWidth * 0.8), behavior: "smooth" });
  };

  return (
    <div className={`home-nav${navScroll.left ? " is-left" : ""}${navScroll.right ? " is-right" : ""}`}>
      {navScroll.left && (
        <button
          type="button"
          className="home-nav-arrow home-nav-arrow--left"
          aria-label={t("nav.scrollLeft")}
          title={t("nav.scrollLeft")}
          onClick={() => scrollNav(-1)}
        >
          <ChevronsLeft size={16} strokeWidth={2} aria-hidden="true" />
        </button>
      )}
      <nav className="home-nav-scroll" ref={scrollRef} aria-label={t("nav.discoverTabsAria")}>
        <div className="home-nav-items">
          {tabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              className="home-nav-item"
              aria-current={activeTab === tab.id ? "page" : undefined}
              onClick={() => onSelectTab(tab.id)}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </nav>
      <Menu.Root open={pickerOpen} onOpenChange={setPickerOpen}>
        <Menu.Trigger className="home-nav-picker">
          <span>{tabs.find(tab => tab.id === activeTab)?.label ?? t("nav.discoverTabsAria")}</span>
          <ChevronDown size={15} />
        </Menu.Trigger>
        <Menu.Portal>
          <Menu.Positioner className="dropdown-positioner" sideOffset={6}>
            <Menu.Popup className="dropdown-content dropdown-list home-nav-menu">
              {tabs.map(tab => (
                <Menu.Item key={tab.id} className="dropdown-item" onClick={() => onSelectTab(tab.id)}
                  data-selected={activeTab === tab.id || undefined}>
                  {tab.label}
                </Menu.Item>
              ))}
            </Menu.Popup>
          </Menu.Positioner>
        </Menu.Portal>
      </Menu.Root>
      {navScroll.right && (
        <button
          type="button"
          className="home-nav-arrow home-nav-arrow--right"
          aria-label={t("nav.scrollRight")}
          title={t("nav.scrollRight")}
          onClick={() => scrollNav(1)}
        >
          <ChevronsRight size={16} strokeWidth={2} aria-hidden="true" />
        </button>
      )}
    </div>
  );
}

function accountSummary(
  account: ApplicationAccountProjection,
  t: (key: StudioMessageKey) => string,
): {
  readonly signedIn: boolean;
  readonly initial: string;
  readonly title: string;
  readonly subtitle: string;
} {
  const signedIn = account.status === "signed-in" || account.status === "needs-refresh";
  const title = signedIn ? (account.profile?.name?.trim() || t("account.defaultName")) : "Hypit";
  const initial = (title.match(/[A-Za-z0-9\u4e00-\u9fff]/u)?.[0] ?? "H").toUpperCase();
  if (signedIn) {
    return {
      signedIn: true,
      initial,
      title,
      subtitle: account.profile?.email ?? t("account.signedInSubtitle"),
    };
  }
  if (account.pendingLogin) {
    return { signedIn: false, initial: "H", title: "Hypit", subtitle: t("account.pendingHint") };
  }
  if (account.status === "reconnect") {
    return { signedIn: false, initial: "H", title: "Hypit", subtitle: t("account.sessionExpired") };
  }
  return { signedIn: false, initial: "H", title: "Hypit", subtitle: t("account.signInHint") };
}

export function Topbar(props: TopbarProps) {
  const { t } = useI18n();
  const bridge = useSurfaceBridge();
  const managedAccount = props.account.mode === "managed";
  const summary = accountSummary(props.account, t);
  const pendingLogin = managedAccount ? undefined : props.account.pendingLogin;
  const workspace = props.workspace;

  const [accountOpen, setAccountOpen] = useState(false);
  const [navOpen, setNavOpen] = useState(false);
  const [languageOpen, setLanguageOpen] = useState(false);
  const onOverlayOpenChange = props.onOverlayOpenChange;

  useEffect(() => {
    onOverlayOpenChange?.(accountOpen || languageOpen || navOpen);
    return () => onOverlayOpenChange?.(false);
  }, [accountOpen, languageOpen, navOpen, onOverlayOpenChange]);
  const [prefersDark, setPrefersDark] = useState(() =>
    typeof window !== "undefined" && window.matchMedia("(prefers-color-scheme: dark)").matches,
  );
  useEffect(() => {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const listener = () => setPrefersDark(media.matches);
    media.addEventListener("change", listener);
    return () => media.removeEventListener("change", listener);
  }, []);
  const resolvedDark = props.themeSetting === "dark" || (props.themeSetting === "system" && prefersDark);
  const [avatarFailed, setAvatarFailed] = useState(false);
  const [refreshingAccount, setRefreshingAccount] = useState(false);
  const rawAvatarUrl = props.account.profile?.avatarUrl;
  const avatarUrl = summary.signedIn && rawAvatarUrl && !avatarFailed
    ? `/api/application/account/avatar?v=${encodeURIComponent(rawAvatarUrl)}`
    : undefined;

  useEffect(() => {
    setAvatarFailed(false);
  }, [rawAvatarUrl]);
  const [authBusy, setAuthBusy] = useState(false);
  const [authError, setAuthError] = useState("");
  const [manualCode, setManualCode] = useState("");
  const [showManual, setShowManual] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState(workspace?.projectName ?? "");
  const [renameBusy, setRenameBusy] = useState(false);
  const [renameError, setRenameError] = useState<string>();
  const renameInputRef = useRef<HTMLInputElement>(null);
  const renameFinishedRef = useRef(false);

  useEffect(() => {
    setRenameDraft(workspace?.projectName ?? "");
  }, [workspace?.projectName]);

  useEffect(() => {
    if (!renaming) return;
    renameFinishedRef.current = false;
    const input = renameInputRef.current;
    if (input) {
      input.focus();
      input.select();
    }
  }, [renaming]);

  const startRename = () => {
    if (!workspace || renameBusy) return;
    setRenameDraft(workspace.projectName);
    setRenameError(undefined);
    setRenaming(true);
  };

  const cancelRename = () => {
    renameFinishedRef.current = true;
    setRenaming(false);
    setRenameDraft(workspace?.projectName ?? "");
  };

  const commitRename = async () => {
    if (renameFinishedRef.current || !workspace || renameBusy) return;
    renameFinishedRef.current = true;
    const next = renameDraft.trim();
    setRenaming(false);
    if (!next || next === workspace.projectName) {
      setRenameDraft(workspace.projectName);
      return;
    }
    setRenameBusy(true);
    setRenameError(undefined);
    try {
      const updated = await renameProjectManifest(workspace.projectId, next);
      workspace.onProjectRenamed(updated.name);
    } catch (error) {
      setRenameDraft(workspace.projectName);
      setRenameError(error instanceof Error ? error.message : String(error));
    } finally {
      setRenameBusy(false);
    }
  };

  const handleRefreshAccount = async () => {
    if (refreshingAccount) return;
    setRefreshingAccount(true);
    setAuthError("");
    try {
      await refreshAccount();
      props.onRefresh?.();
    } catch (error) {
      setAuthError(error instanceof Error ? error.message : String(error));
    } finally {
      setRefreshingAccount(false);
    }
  };

  const handleStartLogin = async () => {
    if (managedAccount || authBusy) return;
    setAuthBusy(true);
    setAuthError("");
    try {
      await launchAccountLoginInNewTab();
      props.onRefresh?.();
    } catch (error) {
      setAuthError(error instanceof Error ? error.message : String(error));
    } finally {
      setAuthBusy(false);
    }
  };

  const handleSubmitManualCode = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!pendingLogin || !manualCode.trim() || authBusy) return;
    setAuthBusy(true);
    setAuthError("");
    try {
      await completeAccountLogin(pendingLogin.id, manualCode.trim());
      setManualCode("");
      setShowManual(false);
      props.onRefresh?.();
    } catch (error) {
      setAuthError(error instanceof Error ? error.message : String(error));
    } finally {
      setAuthBusy(false);
    }
  };

  const handleCancelLogin = async () => {
    if (authBusy) return;
    setAuthBusy(true);
    setAuthError("");
    try {
      await cancelAccountLogin(pendingLogin?.id);
      setManualCode("");
      setShowManual(false);
      props.onRefresh?.();
    } catch (error) {
      setAuthError(error instanceof Error ? error.message : String(error));
    } finally {
      setAuthBusy(false);
    }
  };

  const isWorkspace = props.surface === "workspace";
  const { ref, layout } = useTopbarLayout(props.surface, props.home?.tabs, workspace?.projectName, renaming, bridge.embedded);
  const showCommunity = !isWorkspace && (layout === "wide" || layout === "tight");
  const showPreferences = isWorkspace
    ? layout === "wide"
    : (layout === "wide" || layout === "tight" || layout === "preferences");
  const showProjects = layout !== "account" && layout !== "compact";
  useEffect(() => {
    if (!showPreferences) setLanguageOpen(false);
  }, [showPreferences]);
  const chromeIconSize = isWorkspace ? 18 : 24;

  const projectLink = (
    <a
      href="/projects"
      className={!showProjects ? "dropdown-item" : `studio-chrome-btn${props.surface === "projects" ? " is-active" : ""}`}
      aria-label={t("nav.projects")}
      aria-current={props.surface === "projects" ? "page" : undefined}
      title={t("nav.projects")}
      onClick={(event) => {
        if (!shouldInterceptLinkClick(event)) return;
        event.preventDefault();
        setAccountOpen(false);
        props.onNavigate("/projects");
      }}
    >
      <FolderKanban size={showProjects ? chromeIconSize : 15} strokeWidth={1.75} aria-hidden="true" />
      {!showProjects && <span>{t("nav.projects")}</span>}
    </a>
  );

  const tabs: readonly { readonly id: WorkspaceMode; readonly label: string }[] = [
    { id: "canvas", label: t("nav.mode.canvas") },
    { id: "comments", label: t("nav.mode.comments") },
    { id: "timeline", label: t("nav.mode.timeline") },
  ];

  return (
    <>
      <header ref={ref} data-layout={layout} className="studio-topbar" data-studio-topbar data-surface={props.surface}>
        <div className="studio-topbar-left">
          <a
            className="studio-brand-link"
            href="/new-tab"
            aria-label={t("nav.home")}
            title={t("nav.home")}
            onClick={(event) => {
              if (!shouldInterceptLinkClick(event)) return;
              event.preventDefault();
              if (props.onHomeClick) {
                props.onHomeClick();
              } else if (props.surface === "home" && props.home) {
                props.home.onSelectTab(null);
              } else {
                props.onNavigate("/new-tab");
              }
            }}
          >
            <HypitBrandMark />
          </a>

          {props.surface === "home" && props.home && props.home.tabs.length > 0 && (
            <HomeFormatNav
              onOpenChange={setNavOpen}
              tabs={props.home.tabs}
              activeTab={props.home.activeTab}
              onSelectTab={props.home.onSelectTab}
            />
          )}

          {props.surface === "workspace" && workspace && (
            renaming ? (
              <input
                ref={renameInputRef}
                type="text"
                className="studio-project-title-input"
                aria-label={t("nav.renameProject")}
                value={renameDraft}
                disabled={renameBusy}
                onChange={(event) => setRenameDraft(event.target.value)}
                onBlur={() => void commitRename()}
                onKeyDown={(event) => {
                  event.stopPropagation();
                  if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    void commitRename();
                  } else if (event.key === "Escape") {
                    event.preventDefault();
                    cancelRename();
                  }
                }}
              />
            ) : (
              <button
                type="button"
                className="studio-project-title"
                disabled={renameBusy}
                title={t("nav.renameProjectTitle", { name: workspace.projectName })}
                aria-label={t("nav.renameProjectAria", { name: workspace.projectName })}
                onClick={startRename}
              >
                <span className="studio-project-title-text">{workspace.projectName}</span>
              </button>
            )
          )}

          {props.surface === "projects" && (
            <span className="studio-topbar-crumb">{t("nav.projects")}</span>
          )}

          {props.surface === "settings" && (
            <span className="studio-topbar-crumb">{t("nav.settings")}</span>
          )}
        </div>

        <div className="studio-topbar-center">
          {props.surface === "workspace" && workspace && (
            <nav className="studio-mode-tabs" aria-label={t("nav.modesAria")}>
              {tabs.map((tab) => {
                const href = `/projects/${encodeURIComponent(workspace.projectId)}/${tab.id}`;
                return (
                  <a
                    key={tab.id}
                    href={href}
                    className="studio-mode-tab"
                    aria-current={workspace.activeMode === tab.id ? "page" : undefined}
                    onClick={(event) => {
                      if (!shouldInterceptLinkClick(event)) return;
                      event.preventDefault();
                      workspace.onModeChange(tab.id);
                    }}
                  >
                    {tab.label}
                  </a>
                );
              })}
            </nav>
          )}
        </div>

        <div className="studio-topbar-right">
          {showPreferences && (!bridge.embedded || (!isWorkspace && showCommunity)) && <>
            <div className="studio-topbar-icons">
              {!isWorkspace && showCommunity && COMMUNITY_LINKS.map(({ label, href, Icon }) => (
                <a
                  key={label}
                  href={href}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="studio-chrome-btn"
                  aria-label={label}
                  title={label}
                >
                  <Icon />
                </a>
              ))}

              {!bridge.embedded && (
                <>
                  <LanguageMenu
                    variant="icon"
                    onOpenChange={setLanguageOpen}
                    iconSize={chromeIconSize}
                  />

                  <button
                    type="button"
                    className="studio-chrome-btn"
                    aria-label={resolvedDark ? t("theme.switchToLight") : t("theme.switchToDark")}
                    title={resolvedDark ? t("theme.light") : t("theme.dark")}
                    onClick={() => props.onSetTheme(resolvedDark ? "light" : "dark")}
                  >
                    {resolvedDark
                      ? <Sun size={chromeIconSize} strokeWidth={1.75} aria-hidden="true" />
                      : <Moon size={chromeIconSize} strokeWidth={1.75} aria-hidden="true" />}
                  </button>
                </>
              )}
            </div>
          </>}
          <div className="studio-topbar-personal">
            {showProjects && projectLink}

            <Popover.Root open={accountOpen} onOpenChange={setAccountOpen}>
              <Popover.Trigger
                className={`studio-avatar-btn${summary.signedIn ? " is-connected" : ""}`}
                aria-label={!isWorkspace && !summary.signedIn ? t("account.signInShort") : t("account.label")}
                title={
                  summary.signedIn
                    ? summary.title
                    : props.account.status === "reconnect"
                      ? summary.subtitle
                      : isWorkspace
                        ? t("account.label")
                        : t("account.signedOutSubtitle")
                }
              >
                {!isWorkspace && pendingLogin ? <RefreshCw size={15} className="spin" /> : avatarUrl ? (
                  <img className="studio-avatar-img" src={avatarUrl} alt="" onError={() => setAvatarFailed(true)} />
                ) : summary.signedIn ? (
                  <span className="studio-avatar-initial" aria-hidden="true">{summary.initial}</span>
                ) : (
                  <HypitGuestAvatar />
                )}
                {!isWorkspace && props.account.status === "reconnect" && <span className="account-warning" />}
              </Popover.Trigger>

            <Popover.Portal>
              <Popover.Positioner className="dropdown-positioner" sideOffset={6} align="end">
                <Popover.Popup className="dropdown-content studio-account-popover" aria-label={t("account.label")} initialFocus={false}>
                  <div className="studio-account-identity">
                    <div className="studio-account-header">
                      <span className={`studio-avatar-badge${summary.signedIn ? " is-connected" : ""}`} aria-hidden="true">
                        {avatarUrl ? (
                          <img className="studio-avatar-img" src={avatarUrl} alt="" onError={() => setAvatarFailed(true)} />
                        ) : summary.signedIn ? summary.initial : <HypitGuestAvatar />}
                      </span>
                      <div className="studio-account-meta">
                        <strong>{summary.title}</strong>
                        <small>{summary.subtitle}</small>
                      </div>
                      {(summary.signedIn || pendingLogin || props.account.status === "reconnect") && (
                        <button
                          type="button"
                          className="icon-button"
                          disabled={refreshingAccount}
                          aria-label={t("account.refreshAria")}
                          title={t("account.refresh")}
                          onClick={() => void handleRefreshAccount()}
                        >
                          <RefreshCw size={13} className={refreshingAccount ? "spin" : undefined} />
                        </button>
                      )}
                    </div>

                    {!summary.signedIn && !pendingLogin && !managedAccount && (
                      <button
                        type="button"
                        className="studio-btn-primary studio-account-cta"
                        disabled={authBusy}
                        onClick={() => void handleStartLogin()}
                      >
                        <LogIn size={14} strokeWidth={1.85} aria-hidden="true" />
                        <span>{authBusy ? t("account.openingSignIn") : t("account.signInButton")}</span>
                      </button>
                    )}

                    {pendingLogin && (
                      <div className="studio-account-auth-box">
                        <div className="studio-account-pending-actions">
                          <a
                            className="studio-btn-secondary"
                            href={pendingLogin.authorizationUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                          >
                            <ExternalLink size={13} strokeWidth={1.75} aria-hidden="true" />
                            <span>{t("account.openAuthPage")}</span>
                          </a>
                          <button type="button" className="studio-btn-secondary" disabled={authBusy} onClick={() => void handleCancelLogin()}>
                            {t("account.cancel")}
                          </button>
                        </div>
                        <button type="button" className="studio-text-link" onClick={() => setShowManual((v) => !v)}>
                          {showManual ? t("account.hideManualCode") : t("account.showManualCode")}
                        </button>
                        {showManual && (
                          <form className="studio-account-manual" onSubmit={(e) => void handleSubmitManualCode(e)}>
                            <input
                              value={manualCode}
                              onChange={(e) => setManualCode(e.target.value)}
                              placeholder="code#state"
                              disabled={authBusy}
                            />
                            <button type="submit" className="studio-btn-primary" disabled={authBusy || !manualCode.trim()}>
                              {t("account.submit")}
                            </button>
                          </form>
                        )}
                      </div>
                    )}

                    {(authError || props.account.lastError) && (
                      <p className="studio-field-error">{authError || props.account.lastError}</p>
                    )}
                  </div>

                  <div className="dropdown-separator" aria-hidden="true" />

                  {!showProjects && projectLink}
                  <a
                    href="/settings"
                    className="dropdown-item"
                    onClick={(event) => {
                      if (!shouldInterceptLinkClick(event)) return;
                      event.preventDefault();
                      setAccountOpen(false);
                      props.onNavigate("/settings");
                    }}
                  >
                    <Settings size={15} strokeWidth={1.75} aria-hidden="true" />
                    <span>{t("nav.settings")}</span>
                  </a>
                  {!showPreferences && !bridge.embedded && <>
                    <div className="dropdown-separator" aria-hidden="true" />
                    <LanguageMenu variant="row" />
                    <ThemeMenu themeSetting={props.themeSetting} onSetTheme={props.onSetTheme} />
                  </>}
                  {!isWorkspace && !showCommunity && <>
                    <div className="dropdown-separator" aria-hidden="true" />
                    {COMMUNITY_LINKS.map(({ label, href, Icon }) => (
                      <a className="dropdown-item" key={label} href={href} target="_blank" rel="noopener noreferrer">
                        <Icon width={15} height={15} aria-hidden="true" />
                        <span>{label}</span>
                        <ExternalLink size={13} strokeWidth={1.75} className="account-menu-value" aria-hidden="true" />
                      </a>
                    ))}
                  </>}
                </Popover.Popup>
              </Popover.Positioner>
            </Popover.Portal>
          </Popover.Root>
          </div>
        </div>
      </header>

      <Notice
        message={renameError}
        closeLabel={t("nav.dismissError")}
        onClose={() => setRenameError(undefined)}
      />
    </>
  );
}
