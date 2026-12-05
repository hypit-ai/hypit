import { Tabs } from "@base-ui/react/tabs";
import { useState, type ReactNode } from "react";

export type InspectorPage = { readonly id: string; readonly label: string; readonly content: ReactNode };

export function InspectorTabs({ pages, secondary = false }: {
  readonly pages: readonly [InspectorPage, ...InspectorPage[]];
  readonly secondary?: boolean;
}) {
  const [requested, setRequested] = useState<string>();
  const active = pages.find(page => page.id === requested) ?? pages[0];
  if (pages.length === 1) {
    return secondary ? active.content : <>
      <header className="nle-properties-tabs"><h2>{active.label}</h2></header>
      <div className="nle-panel-body">{active.content}</div>
    </>;
  }
  return <Tabs.Root className={secondary ? "nle-properties-secondary" : "nle-properties-navigation"}
    value={active.id} onValueChange={setRequested}>
    <Tabs.List className={secondary ? "nle-segmented" : "nle-properties-tabs"}
      aria-label={secondary ? "属性子页" : "属性页"}>
      {pages.map(page => <Tabs.Tab key={page.id} value={page.id}>{page.label}</Tabs.Tab>)}
    </Tabs.List>
    {pages.map(page => <Tabs.Panel key={page.id} value={page.id}
      className={secondary ? undefined : "nle-panel-body"}>{page.content}</Tabs.Panel>)}
  </Tabs.Root>;
}
