import { Tabs } from "@base-ui/react/tabs";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useNleT } from "./i18n.js";

export type InspectorPage = {
  readonly id: string;
  readonly label: string;
  readonly actions?: ReactNode;
  readonly content: ReactNode;
};

export function InspectorTabs({ pages, requestedTab, onTabChange }: {
  readonly pages: readonly [InspectorPage, ...InspectorPage[]];
  readonly requestedTab?: { readonly id: string; readonly token: number } | undefined;
  readonly onTabChange?: ((id: string) => void) | undefined;
}) {
  const t = useNleT();
  const [requested, setRequested] = useState<string | undefined>(requestedTab?.id);
  const lastToken = useRef(requestedTab?.token);
  useEffect(() => {
    if (requestedTab !== undefined && requestedTab.token !== lastToken.current) {
      lastToken.current = requestedTab.token;
      setRequested(requestedTab.id);
    }
  }, [requestedTab]);
  const active = pages.find(page => page.id === requested) ?? pages[0];
  useEffect(() => {
    onTabChange?.(active.id);
  }, [active.id, onTabChange]);
  if (pages.length === 1) {
    return <>
      <header className="nle-properties-tabs">
        <h2>{active.label}</h2>
        {active.actions !== undefined && <div className="nle-properties-actions">{active.actions}</div>}
      </header>
      <div className="nle-panel-body">{active.content}</div>
    </>;
  }
  return <Tabs.Root className="nle-properties-navigation"
    value={active.id} onValueChange={setRequested}>
    <header className="nle-properties-tabs">
      <Tabs.List className="nle-properties-tab-list" aria-label={t("inspector.tabsAria")}>
        {pages.map(page => <Tabs.Tab key={page.id} value={page.id}>{page.label}</Tabs.Tab>)}
      </Tabs.List>
      {active.actions !== undefined && <div className="nle-properties-actions">{active.actions}</div>}
    </header>
    {pages.map(page => <Tabs.Panel key={page.id} value={page.id}
      className="nle-panel-body">{page.content}</Tabs.Panel>)}
  </Tabs.Root>;
}
