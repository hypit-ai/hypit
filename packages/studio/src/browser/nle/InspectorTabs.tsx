import { Tabs } from "@base-ui/react/tabs";
import { useState, type ReactNode } from "react";
import { useNleT } from "./i18n.js";

export type InspectorPage = { readonly id: string; readonly label: string; readonly content: ReactNode };

export function InspectorTabs({ pages }: {
  readonly pages: readonly [InspectorPage, ...InspectorPage[]];
}) {
  const t = useNleT();
  const [requested, setRequested] = useState<string>();
  const active = pages.find(page => page.id === requested) ?? pages[0];
  if (pages.length === 1) {
    return <>
      <header className="nle-properties-tabs"><h2>{active.label}</h2></header>
      <div className="nle-panel-body">{active.content}</div>
    </>;
  }
  return <Tabs.Root className="nle-properties-navigation"
    value={active.id} onValueChange={setRequested}>
    <Tabs.List className="nle-properties-tabs" aria-label={t("inspector.tabsAria")}>
      {pages.map(page => <Tabs.Tab key={page.id} value={page.id}>{page.label}</Tabs.Tab>)}
    </Tabs.List>
    {pages.map(page => <Tabs.Panel key={page.id} value={page.id}
      className="nle-panel-body">{page.content}</Tabs.Panel>)}
  </Tabs.Root>;
}
