import { useState } from "react";
import { Trash2 } from "lucide-react";
import type { CanvasDocument, CanvasSource } from "@hypit/canvas";
import type { CanvasReferenceReplacement } from "@hypit/canvas/session/protocol";
import { useCanvasT } from "./i18n.js";
import { fieldLabel } from "./presentation.js";
import { useCanvasSessionClient } from "./session.js";
import { Dialog, Picker } from "./ui.js";
import { activeFields, dependsOn, nodeTitle, outputsFor, supplies, wires, type CanvasBoardCatalog as Catalog, type Wire } from "@hypit/canvas/board";

const portKey = (source: CanvasSource) => JSON.stringify([source.node, source.output]);

export function RemoveObjectsDialog({ ids, board, catalog, revision, busy, close, onRemoved }: {
  ids: string[]; board: CanvasDocument; catalog: Catalog; revision: string; busy: boolean; close: () => void; onRemoved: () => void;
}) {
  const t = useCanvasT();
  const session = useCanvasSessionClient();
  const [chosen, setChosen] = useState<Readonly<Record<string, string>>>({});
  const removing = new Set(ids);
  const nodes = new Map(board.nodes.map(node => [node.id, node]));
  const allLinks = wires(board);
  const liveLinks = allLinks.filter(link => !removing.has(link.target));
  const affected = liveLinks.filter(link => removing.has(link.source.node));
  const kept = liveLinks.filter(link => !removing.has(link.source.node));
  const groups = new Map<string, Wire[]>();
  for (const link of affected) {
    const key = portKey(link.source), group = groups.get(key) ?? [];
    group.push(link); groups.set(key, group);
  }
  const rows = [...groups].map(([key, links]) => {
    const source = links[0]!.source;
    const choices = board.nodes.flatMap(node => removing.has(node.id) ? [] : outputsFor(node).flatMap(output =>
      links.every(link => {
        const target = nodes.get(link.target);
        if (!target || !("recipe" in target)) return false;
        const model = catalog.models.find(model => model.id === target.recipe.model);
        const field = model && activeFields(target, model).find(field => field.name === link.input);
        return field && supplies(node, output, field, catalog) && !dependsOn(kept, node.id, link.target);
      }) ? [{ source: { node: node.id, output }, value: portKey({ node: node.id, output }),
        label: nodeTitle(node, catalog.models) + " / " + fieldLabel(output) }] : []));
    return { key, source, links, choices };
  });
  const replacements = new Map(rows.flatMap(row => {
    const picked = row.choices.find(choice => choice.value === chosen[row.key]);
    return picked ? [[row.key, picked.source] as const] : [];
  }));
  const replacementList: CanvasReferenceReplacement[] = rows.flatMap(row => {
    const to = replacements.get(row.key);
    return to ? [{ from: row.source, to }] : [];
  });
  const rewritten = affected.flatMap(link => {
    const source = replacements.get(portKey(link.source));
    return source ? [{ ...link, source }] : [];
  });
  const cyclic = rewritten.some(link => dependsOn([...kept, ...rewritten], link.source.node, link.target));
  const ready = rows.length > 0 && replacements.size === rows.length && !cyclic;
  const targetIds = ids.filter(id => nodes.has(id));

  return <Dialog title={t("removeDialog.title")} close={close}>
    <div className="canvas-dialog-form">
      <ul>{ids.flatMap(id => { const node = nodes.get(id); return node ? [<li key={id}>{nodeTitle(node, catalog.models)}</li>] : []; })}</ul>
      {rows.map(row => <section className="canvas-replacement" key={row.key}>
        <strong>{nodeTitle(nodes.get(row.source.node)!, catalog.models)} / {fieldLabel(row.source.output)}</strong>
        <ul>{row.links.map(link => <li key={JSON.stringify([link.target, link.input, link.index])}>
          {nodeTitle(nodes.get(link.target)!, catalog.models)} / {fieldLabel(link.input)}
        </li>)}</ul>
        <Picker label={t("removeDialog.replaceReference") + " / " + fieldLabel(row.source.output)}
          value={chosen[row.key] ?? ""} disabled={busy || !row.choices.length}
          options={[{ value: "", label: row.choices.length ? t("removeDialog.chooseReplacement") : t("removeDialog.noCompatibleSource") }, ...row.choices]}
          onChange={value => setChosen(current => ({ ...current, [row.key]: value }))}/>
      </section>)}
      {cyclic && <p role="alert" className="canvas-error-text">{t("removeDialog.circularError")}</p>}
      <div className="canvas-dialog-actions">
        <button type="button" className="button danger" disabled={busy || !targetIds.length}
          onClick={() => void session.operate({ kind: "node.remove", nodes: targetIds, expectedRevision: revision }).then(onRemoved).catch(() => {})}>
          <Trash2 size={15}/>{affected.length ? t("removeDialog.deleteAndDisconnect") : t("common.delete")}
        </button>
        {rows.length > 0 && <>
          <button type="button" className="button" disabled={busy || !ready}
            onClick={() => void session.operate({ kind: "node.remove", nodes: targetIds, replacements: replacementList, onlyReplace: true, expectedRevision: revision }).then(() => setChosen({})).catch(() => {})}>
            {t("removeDialog.replaceReferences")}
          </button>
          <button type="button" className="button primary" disabled={busy || !ready}
            onClick={() => void session.operate({ kind: "node.remove", nodes: targetIds, replacements: replacementList, expectedRevision: revision }).then(onRemoved).catch(() => {})}>
            {t("removeDialog.replaceAndDelete")}
          </button>
        </>}
      </div>
    </div>
  </Dialog>;
}
