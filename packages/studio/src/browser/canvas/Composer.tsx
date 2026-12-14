import { useLayoutEffect, useRef, useState } from "react";
import { Menu } from "@base-ui/react/menu";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { AudioLines, ChevronDown, FolderOpen, GitBranch, GripVertical, Maximize2, Minimize2, MousePointer2, Plus, Unlink, Upload, X } from "lucide-react";
import type { CanvasCommand, CanvasDocument, CanvasValue } from "@hypit/canvas";
import { activeFields, inputCommand, nodeTitle, values, type CanvasBoardCatalog as Catalog, type CanvasModelField as Field } from "@hypit/canvas/board";
import type { JsonValue } from "@hypit/execution";
import type { CanvasModel } from "@hypit/canvas/session/protocol";
import { useCanvasCamera } from "./canvas-camera.js";
import { NodePanel } from "./NodePanel.js";
import { MediaPicker } from "./MediaPicker.js";
import { ModelPicker } from "./ModelPicker.js";
import { GenerationActions } from "./GenerationActions.js";
import { GenerationSettings, SwitchControl } from "./GenerationSettings.js";
import { canvasPlural, useCanvasT } from "./i18n.js";
import { resolveModelLayout, type ResolvedSettingField } from "./modelLayout.js";
import { expandMotion, heightExpandMotion, popupMotion } from "./motion.js";
import { fieldLabel, mediaName, MediaPreview, MediaThumbnail, modelCategory, resolveNodePreview } from "./presentation.js";
import { currentSelection, useCanvasSession, useCanvasSessionClient, type Recipe } from "./session.js";
import { Dialog, DraftField, IconButton } from "./ui.js";

const labelFor = (field: Field) => field.label ?? fieldLabel(field.name);
export type PickTarget = { node: string; field: string; index?: number };

function bindingCommand(node: Recipe, field: Field, value: CanvasValue, index?: number) {
  if (field.kind !== "resources") return inputCommand(node.id, field.name, value);
  const next = [...values(node.recipe.inputs[field.name])];
  next[index ?? next.length] = value;
  return inputCommand(node.id, field.name, { items: next });
}

export function referenceCommands(node: Recipe, field: Field, value: CanvasValue, index?: number) {
  return [bindingCommand(node, field, value, index)];
}

function BindingTile({ source, label, board }: { source: CanvasValue; label: string; board: CanvasDocument }) {
  const session = useCanvasSessionClient();
  const { catalog } = useCanvasSession();
  const origin = "from" in source ? board.nodes.find(candidate => candidate.id === source.from.node) : undefined;
  const selection = "from" in source ? currentSelection(board.results[source.from.node]?.current) : undefined;
  const resolved = origin ? resolveNodePreview(session.projectId, origin, catalog, selection) : undefined;
  if ("media" in source) return <MediaThumbnail path={source.media.path} title={label}/>;
  return <span className="reference-thumbnail" aria-label={label}>{resolved && !resolved.mediaType.startsWith("audio/")
    ? <MediaPreview resource={{ url: resolved.posterUrl, mediaType: resolved.mediaType }} title={label}/> : <GitBranch size={16}/>}</span>;
}

function remainingCapacity(node: Recipe, field: Field, model: CanvasModel | undefined, replace = false): number {
  if (replace) return 1;
  const refs = values(node.recipe.inputs[field.name]);
  if (field.kind !== "resources") return refs.length ? 0 : 1;
  let limit = field.maxItems ?? Infinity;
  for (const rule of model?.constraints?.maxSum ?? []) {
    if (!rule.fields.includes(field.name)) continue;
    let otherUsed = 0;
    for (const other of rule.fields) {
      if (other === field.name) continue;
      const otherField = model?.authoring.find(item => item.name === other);
      if (otherField?.kind === "resource" || otherField?.kind === "resources") {
        otherUsed += values(node.recipe.inputs[other]).length;
      }
    }
    limit = Math.min(limit, Math.max(0, rule.limit - otherUsed));
  }
  return Math.max(0, limit - refs.length);
}

function ReferenceSourceTrigger({ node, field, model, catalog, revision, pick, busy, replace = false, trigger, onError, onUploading }: {
  node: Recipe; field: Field; model?: CanvasModel | undefined; catalog: Catalog; revision: string;
  pick: (target: PickTarget) => void; busy: boolean; replace?: boolean;
  trigger: React.ReactNode; onError: (message: string) => void; onUploading: (state: boolean) => void;
}) {
  const t = useCanvasT();
  const session = useCanvasSessionClient();
  const [library, setLibrary] = useState(false);
  const [uploading, setUploading] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const locked = useRef(false);
  const refs = values(node.recipe.inputs[field.name]);
  const list = field.kind === "resources" && !replace;
  const remaining = remainingCapacity(node, field, model, replace);

  async function add(items: CanvasValue[]) {
    if (!items.length || items.length > remaining) throw new Error(t("composer.tooManyReferences"));
    const nextRefs = list ? [...refs, ...items] : items;
    const commands: CanvasCommand[] = [list
      ? inputCommand(node.id, field.name, { items: nextRefs })
      : inputCommand(node.id, field.name, items[0]!)];
    // Keep maxSum partner fields (e.g. Seedream `images + n <= 15`) automatically within bounds.
    for (const rule of model?.constraints?.maxSum ?? []) {
      if (!rule.fields.includes(field.name)) continue;
      for (const partnerName of rule.fields) {
        if (partnerName === field.name) continue;
        const partnerField = model?.authoring.find(item => item.name === partnerName);
        if (partnerField?.kind !== "number") continue;
        const binding = node.recipe.inputs[partnerName];
        const current = binding && "value" in binding && typeof binding.value === "number"
          ? binding.value
          : typeof partnerField.default === "number" ? partnerField.default : 1;
        const maxAllowed = Math.max(partnerField.range?.[0] ?? 1, rule.limit - nextRefs.length);
        if (current > maxAllowed) commands.push(inputCommand(node.id, partnerName, { value: maxAllowed }));
      }
    }
    await session.commit(commands, revision);
  }

  async function upload(files: File[]) {
    if (locked.current || !files.length) return;
    if (files.length > remaining) {
      onError(canvasPlural(remaining, { one: t("composer.maxFiles.one"), other: t("composer.maxFiles.other") }));
      return;
    }
    locked.current = true; setUploading(true); onUploading(true); onError("");
    try {
      const imported = await Promise.all(files.map(file => session.importMedia(file)));
      await session.refreshCatalog();
      await add(imported.map(media => ({ media })));
    } catch (failure) { onError(failure instanceof Error ? failure.message : String(failure)); }
    finally { locked.current = false; setUploading(false); onUploading(false); }
  }

  const accept = field.media ? field.media + "/*" : "image/*,video/*,audio/*";
  return <>
    <Menu.Root modal={false}>
      {trigger}
      <Menu.Portal><Menu.Positioner className="dropdown-positioner" side="top" align="start" sideOffset={6} collisionPadding={12}>
        <Menu.Popup className="dropdown-content dropdown-menu">
          <Menu.Item className="dropdown-item" onClick={() => { onError(""); setLibrary(true); }}>
            <FolderOpen size={15}/><span>{t("composer.chooseFromLibrary")}</span>
          </Menu.Item>
          <Menu.Item className="dropdown-item" onClick={() => { onError(""); fileInput.current?.click(); }}>
            <Upload size={15}/><span>{t("composer.importLocalFile")}</span>
          </Menu.Item>
          <Menu.Item className="dropdown-item" onClick={() => {
            onError("");
            pick({ node: node.id, field: field.name });
          }}>
            <MousePointer2 size={15}/><span>{t("composer.selectFromCanvas")}</span>
          </Menu.Item>
        </Menu.Popup>
      </Menu.Positioner></Menu.Portal>
    </Menu.Root>
    <input ref={fileInput} type="file" accept={accept} multiple={list && remaining > 1} hidden onChange={event => {
      const files = Array.from(event.currentTarget.files ?? []);
      event.currentTarget.value = "";
      void upload(files);
    }}/>
    {library && <MediaPicker catalog={catalog} media={field.media} limit={remaining} disabled={busy || uploading}
      confirmLabel={replace ? t("composer.replaceReference") : t("composer.addReference")}
      close={() => setLibrary(false)}
      onConfirm={items => add(items.map(item => ({ media: item.reference })))}/>}
  </>;
}

function ReferenceFieldGroup({ node, field, model, board, catalog, revision, locate, pick, busy, disabledHint }: {
  node: Recipe; field: Field; model?: CanvasModel | undefined; board: CanvasDocument; catalog: Catalog; revision: string;
  locate: (id: string) => void; pick: (target: PickTarget) => void; busy: boolean; disabledHint?: string | undefined;
}) {
  const t = useCanvasT();
  const session = useCanvasSessionClient();
  const label = labelFor(field);
  const [dragging, setDragging] = useState<number>();
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState("");
  const refs = values(node.recipe.inputs[field.name]);
  const list = field.kind === "resources";
  const isAudioSlot = field.media === "audio";
  const slotDisabled = Boolean(disabledHint);
  const remaining = remainingCapacity(node, field, model);
  const bindingLabel = (source: CanvasValue) => "media" in source ? mediaName(source.media.path)
    : "from" in source ? (() => {
      const origin = board.nodes.find(candidate => candidate.id === source.from.node);
      return origin ? nodeTitle(origin, catalog.models) : source.from.node;
    })() : "";

  const writeList = (items: readonly CanvasValue[]) =>
    void session.commit([inputCommand(node.id, field.name, items.length ? { items } : undefined)], revision).catch(() => {});
  const remove = (index: number) => list ? writeList(refs.filter((_, item) => item !== index))
    : void session.commit([inputCommand(node.id, field.name)], revision).catch(() => {});
  const move = (from: number, to: number) => {
    if (from === to) return;
    const next = [...refs];
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved!);
    writeList(next);
  };

  return <div className={`generation-reference-group${isAudioSlot ? " is-audio" : ""}`}>
    <span className="generation-reference-label">
      <span>{label}</span>
      {list && <span className="canvas-reference-capacity" role="status">{uploading ? t("composer.importing")
        : field.maxItems === undefined ? `${refs.length}` : `${refs.length} / ${field.maxItems}`}</span>}
      {!list && uploading && <span className="canvas-reference-capacity" role="status">{t("composer.importing")}</span>}
    </span>
    <div className="generation-reference-slots">
      {refs.map((source, index) => {
        const name = bindingLabel(source);
        if (isAudioSlot) {
          return <span className={`generation-audio-chip${dragging === index ? " is-dragging" : ""}`}
            key={index} draggable={list && refs.length > 1 && !busy}
            onDragStart={() => setDragging(index)} onDragOver={event => { if (dragging !== undefined) event.preventDefault(); }}
            onDrop={event => { event.preventDefault(); if (dragging !== undefined) move(dragging, index); setDragging(undefined); }}
            onDragEnd={() => setDragging(undefined)}>
            {list ? <button type="button" className="generation-audio-chip-main" title={name}
              onClick={() => { if ("from" in source) locate(source.from.node); }}>
              <AudioLines size={13} aria-hidden="true"/>
              <span className="generation-audio-chip-name">{name}</span>
            </button> : <ReferenceSourceTrigger node={node} field={field} model={model} catalog={catalog} revision={revision}
              pick={pick} busy={busy} replace onError={setError} onUploading={setUploading}
              trigger={<Menu.Trigger className="generation-audio-chip-main" title={t("composer.replaceTarget", { name })} disabled={busy || uploading}>
                <AudioLines size={13} aria-hidden="true"/>
                <span className="generation-audio-chip-name">{name}</span>
              </Menu.Trigger>}/>}
            <button type="button" className="generation-audio-chip-remove" aria-label={t("composer.removeReference", { name })}
              disabled={busy} onClick={event => { event.stopPropagation(); remove(index); }}><X size={12}/></button>
          </span>;
        }
        return <span className={`generation-reference-slot${dragging === index ? " is-dragging" : ""}`}
          key={index} draggable={list && refs.length > 1 && !busy}
          onDragStart={() => setDragging(index)} onDragOver={event => { if (dragging !== undefined) event.preventDefault(); }}
          onDrop={event => { event.preventDefault(); if (dragging !== undefined) move(dragging, index); setDragging(undefined); }}
          onDragEnd={() => setDragging(undefined)}>
          {list ? <button type="button" className="generation-reference-preview" title={name}
            onClick={() => { if ("from" in source) locate(source.from.node); }}>
            <BindingTile source={source} label={name} board={board}/>
          </button> : <ReferenceSourceTrigger node={node} field={field} model={model} catalog={catalog} revision={revision}
            pick={pick} busy={busy} replace onError={setError} onUploading={setUploading}
            trigger={<Menu.Trigger className="generation-reference-preview" title={t("composer.replaceTarget", { name })} disabled={busy || uploading}>
              <BindingTile source={source} label={name} board={board}/>
            </Menu.Trigger>}/>}
          {list && refs.length > 1 && <span className="generation-reference-grip" aria-hidden="true"><GripVertical size={12}/></span>}
          <button type="button" className="generation-reference-remove" aria-label={t("composer.removeReference", { name })}
            disabled={busy} onClick={event => { event.stopPropagation(); remove(index); }}><X size={11}/></button>
        </span>;
      })}
      {remaining > 0 && <ReferenceSourceTrigger node={node} field={field} model={model} catalog={catalog} revision={revision}
        pick={pick} busy={busy} onError={setError} onUploading={setUploading}
        trigger={isAudioSlot
          ? <Menu.Trigger className="generation-audio-add" aria-label={label} title={disabledHint ?? label} disabled={busy || uploading || slotDisabled}>
              <Plus size={14} aria-hidden="true"/>
              <span>{refs.length ? t("composer.addAudio") : t("composer.chooseAudio")}</span>
            </Menu.Trigger>
          : <Menu.Trigger className="generation-reference-add" aria-label={label} title={disabledHint ?? label} disabled={busy || uploading || slotDisabled}>
              <Plus size={18}/>
            </Menu.Trigger>}/>}
    </div>
    {error && <span className="canvas-reference-error" role="alert">{error}</span>}
  </div>;
}

function SurfaceMediaBar({ node, model, slots, board, catalog, revision, locate, pick, busy }: {
  node: Recipe; model?: CanvasModel | undefined; slots: readonly Field[]; board: CanvasDocument; catalog: Catalog; revision: string;
  locate: (id: string) => void; pick: (target: PickTarget) => void; busy: boolean;
}) {
  const t = useCanvasT();
  if (!slots.length) return null;
  const slotsByName = new Map(slots.map(field => [field.name, field]));
  const disabledHintFor = (field: Field): string | undefined => {
    for (const rule of model?.constraints?.requiresOther ?? []) {
      if (rule.field !== field.name) continue;
      const satisfied = rule.anyOf.some(other => values(node.recipe.inputs[other]).length > 0);
      if (!satisfied) {
        const names = rule.anyOf.map(other => {
          const target = slotsByName.get(other);
          return target ? labelFor(target) : fieldLabel(other);
        });
        return t("composer.addFirst", { names: names.join(t("composer.orSeparator")) });
      }
    }
    return undefined;
  };
  return <div className="generation-reference-groups">
    {slots.map(field => <ReferenceFieldGroup key={field.name} node={node} field={field} model={model}
      board={board} catalog={catalog} revision={revision}
      locate={locate} pick={pick} busy={busy} disabledHint={disabledHintFor(field)}/>)}
  </div>;
}

export function Composer({ node, board, catalog, revision, busy, suspended, sidePanelOpen = false, close, locate, pick, refresh }: {
  node: Recipe; board: CanvasDocument; catalog: Catalog; revision: string; busy: boolean; suspended: boolean;
  sidePanelOpen?: boolean; close: () => void; locate: (id: string) => void; pick: (target: PickTarget) => void; refresh: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  return <NodePanel nodeId={node.id} suspended={suspended} expanded={expanded} sidePanelOpen={sidePanelOpen}>
    <RecipeComposer node={node} board={board} catalog={catalog} revision={revision} busy={busy}
      close={close} locate={locate} pick={pick} refresh={refresh} expanded={expanded} setExpanded={setExpanded}/>
  </NodePanel>;
}

function RecipeComposer({ node, board, catalog, revision, busy, close, locate, pick, refresh, expanded, setExpanded }: {
  node: Recipe; board: CanvasDocument; catalog: Catalog; revision: string; busy: boolean;
  close: () => void; locate: (id: string) => void; pick: (target: PickTarget) => void; refresh: () => void;
  expanded: boolean; setExpanded: (next: boolean) => void;
}) {
  const t = useCanvasT();
  const session = useCanvasSessionClient();
  const [extraOpen, setExtraOpen] = useState(false);
  const composerRef = useRef<HTMLElement>(null);
  const extraTrayRef = useRef<HTMLDivElement>(null);
  const camera = useCanvasCamera();
  const [switching, setSwitching] = useState<{ model: CanvasModel; revision: string; links: string[] }>();
  const reduced = useReducedMotion();
  useLayoutEffect(() => {
    if (!extraOpen || expanded) return;
    const composer = composerRef.current;
    const tray = extraTrayRef.current;
    const surfaceHost = camera.getSurfaceHost();
    if (!composer || !tray || !surfaceHost) return;
    const panelRect = composer.getBoundingClientRect();
    const viewRect = surfaceHost.getBoundingClientRect();
    const trayHeight = tray.scrollHeight;
    if (trayHeight <= 0) return;
    const projectedBottom = panelRect.bottom + 6 + trayHeight;
    const overflow = projectedBottom - (viewRect.bottom - 16);
    if (overflow <= 0) return;
    const viewport = camera.getViewport();
    const cardBox = camera.getCardBox(node.id);
    let clampSlack = 0;
    if (cardBox) {
      const nodeBottom = viewRect.top + (cardBox.y + cardBox.height) * viewport.zoom + viewport.y;
      const desiredTop = nodeBottom + 16;
      if (panelRect.top < desiredTop && panelRect.top >= nodeBottom - 4) {
        clampSlack = desiredTop - panelRect.top;
      }
    }
    const shift = Math.ceil(overflow + clampSlack);
    void camera.setViewport({ x: viewport.x, y: viewport.y - shift, zoom: viewport.zoom }, { duration: reduced ? 0 : 200 });
  }, [camera, extraOpen, expanded, node.id, reduced]);
  const model = catalog.models.find(item => item.id === node.recipe.model);
  const category = modelCategory(model)?.id;
  const fields = model ? activeFields(node, model) : [];
  const fieldsByName = new Map(fields.map(field => [field.name, field]));
  const layout = resolveModelLayout(model, fields);

  const namedContent = layout.content.length > 1;

  const stringValue = (field: Field) => {
    const binding = node.recipe.inputs[field.name];
    if (binding && "value" in binding && binding.value !== undefined && binding.value !== null) {
      if (field.kind === "choice" && field.choices && !field.choices.includes(String(binding.value))) {
        return String(field.default ?? field.choices[0] ?? "");
      }
      if (field.kind === "number" && typeof binding.value === "number") {
        if (field.numberChoices && !field.numberChoices.includes(binding.value)) {
          return String(field.default ?? field.numberChoices[0] ?? "");
        }
        if (field.range) {
          const [min, max] = field.range;
          if (binding.value < min || binding.value > max) {
            return String(Math.min(max, Math.max(min, binding.value)));
          }
        }
      }
      return String(binding.value);
    }
    if (field.default !== undefined) return String(field.default);
    if (field.required) {
      if (field.kind === "choice" && field.choices?.[0] !== undefined) return field.choices[0];
      if (field.kind === "number" && field.numberChoices?.[0] !== undefined) return String(field.numberChoices[0]);
    }
    return "";
  };
  const boolValue = (field: Field) => {
    const binding = node.recipe.inputs[field.name];
    if (binding && "value" in binding) return Boolean(binding.value);
    return Boolean(field.default);
  };
  const isFieldModified = (field: Field) => {
    const fallback = field.default ?? (field.kind === "boolean" ? false : undefined);
    const binding = node.recipe.inputs[field.name];
    const value = binding !== undefined && "value" in binding ? binding.value : fallback;
    return JSON.stringify(value ?? fallback) !== JSON.stringify(fallback);
  };

  const models = catalog.palette.filter(item =>
    (model ? item.protocol === model.protocol : item.media === node.media)
    && item.id !== node.recipe.model,
  );
  if (model) models.unshift(model);
  const tip = model?.protocol === "speech-generation.v1" ? t("composer.speechGeneration")
    : model?.protocol === "music-generation.v1" ? t("composer.musicGeneration")
    : model?.protocol === "sound-effect.v1" ? t("composer.soundEffectGeneration")
    : category === "image" ? t("composer.imageGeneration")
    : category === "audio" ? t("composer.audioGeneration")
    : t("composer.videoGeneration");

  function write(field: Field, raw: string, at: string) {
    const trimmed = raw.trim();
    let value: JsonValue | undefined;
    if (field.kind === "boolean") value = raw === "true";
    else if (field.kind === "number") {
      if (trimmed !== "") {
        const number = Number(trimmed);
        if (!Number.isFinite(number)) return Promise.reject(new Error(t("composer.invalidNumber")));
        value = number;
      }
    } else if (trimmed !== "") value = raw;
    const command: CanvasCommand = value === undefined
      ? { kind: "input.clear", node: node.id, input: field.name }
      : { kind: "input.set", node: node.id, input: field.name, binding: { value } };
    return session.commit([command], at).then(() => undefined);
  }

  async function chooseModel(id: string) {
    const chosen = models.find(item => item.id === id);
    if (!chosen || chosen.id === node.recipe.model) return;
    try {
      const preview = await session.observe({ kind: "model-change", node: node.id, model: chosen.id });
      if (preview.kind !== "model-change") return;
      if (preview.dropped.length) setSwitching({ model: chosen, revision: preview.revision, links: [...preview.dropped] });
      else await switchModel(chosen, preview.revision);
    } catch (failure) { session.report(failure); }
  }

  async function switchModel(chosen: CanvasModel, at: string) {
    setSwitching(undefined);
    await session.commit([{ kind: "node.set-model", node: node.id, model: chosen.id }], at);
  }

  const renderLinked = (field: Field) => {
    const binding = node.recipe.inputs[field.name];
    if (!binding || !("from" in binding)) return undefined;
    const origin = board.nodes.find(candidate => candidate.id === binding.from.node);
    const name = origin ? nodeTitle(origin, catalog.models) : binding.from.node;
    return <span className="graph-linked-field">
      <button type="button" onClick={() => locate(binding.from.node)}><GitBranch size={13}/><span>{name}</span></button>
      <IconButton label={t("common.disconnect")} disabled={busy}
        onClick={() => void session.commit([{ kind: "input.clear", node: node.id, input: field.name }], revision).catch(() => {})}><Unlink size={13}/></IconButton>
    </span>;
  };

  const toSettingItems = (entries: readonly ResolvedSettingField[]) => entries.map(({ field, control, randomizable, locked }) => {
    const linked = renderLinked(field);
    if (linked) return { field, binding: linked };

    let effectiveField = field;
    let effectiveLocked = Boolean(locked);
    let displayOverride: string | undefined;
    let lockedHint: string | undefined;

    // Enforce maxSum constraints (e.g. Seedream `images + n <= 15`) directly in the selectable range.
    if (effectiveField.kind === "number" && effectiveField.range !== undefined) {
      let [min, max] = effectiveField.range;
      for (const rule of model?.constraints?.maxSum ?? []) {
        if (!rule.fields.includes(effectiveField.name)) continue;
        let used = 0;
        for (const other of rule.fields) {
          if (other === effectiveField.name) continue;
          used += values(node.recipe.inputs[other]).length;
        }
        const capped = Math.max(min, Math.min(max, rule.limit - used));
        if (capped < max) {
          max = capped;
          effectiveField = { ...effectiveField, range: [min, max] };
        }
      }
    }

    // Enforce mutually exclusive constraints (e.g. PixVerse `duration` disabled when `referenceVideos` is bound).
    for (const rule of model?.constraints?.requiredUnlessPresent ?? []) {
      if (rule.field !== effectiveField.name || !rule.forbidWhenPresent) continue;
      if (values(node.recipe.inputs[rule.unlessPresent]).length > 0) {
        effectiveLocked = true;
        displayOverride = t("composer.followVideo");
        lockedHint = t("composer.durationFollowsVideo");
      }
    }

    return {
      field: effectiveField,
      control,
      value: stringValue(effectiveField),
      ...(displayOverride ? { displayOverride } : {}),
      ...(effectiveField.kind === "boolean" ? { boolValue: boolValue(effectiveField) } : {}),
      ...(isFieldModified(effectiveField) ? { modified: true } : {}),
      ...(randomizable ? { randomizable } : {}),
      ...(effectiveLocked ? { locked: true } : {}),
      ...(lockedHint ? { lockedHint } : {}),
    };
  });

  const handleSettingChange = (name: string, next: string) => {
    const field = fieldsByName.get(name);
    if (field) void write(field, next, revision).catch(() => {});
  };
  const handleSettingSave = (name: string, next: string, at: string) => {
    const field = fieldsByName.get(name);
    return field ? write(field, next, at) : Promise.resolve();
  };

  return <motion.section ref={composerRef} className={`generation-composer${expanded ? " is-expanded" : ""}`} aria-label={tip}
    onKeyDown={event => {
      if (!expanded || event.defaultPrevented || event.key !== "Escape") return;
      event.stopPropagation(); setExpanded(false);
    }}
    {...popupMotion(reduced, .94)}>
    <div className="generation-composer-corner-actions">
      {layout.content.length > 0 && <IconButton label={expanded ? t("composer.collapseEditor") : t("composer.expandEditor")}
        aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? <Minimize2 size={14}/> : <Maximize2 size={14}/>}</IconButton>}
      <IconButton label={t("common.close")} onClick={close}><X size={14}/></IconButton>
    </div>
    <div className="generation-composer-scroll">
      <div className="generation-compose-form">
        <SurfaceMediaBar node={node} model={model} slots={layout.media} board={board} catalog={catalog} revision={revision} locate={locate} pick={pick} busy={busy}/>

        {layout.content.length > 0 && <div className={`generation-text-blocks${namedContent ? " is-multi" : ""}${layout.media.length === 0 ? " no-media" : ""}`}>
          {layout.content.map(({ field, emphasis, toggleField }) => {
            const toggleOn = toggleField ? boolValue(toggleField) : false;
            const disabledInput = Boolean(field.disabled);
            const collapsedByToggle = Boolean(toggleField) && disabledInput;
            const heading = labelFor(field);
            const toggleLabel = toggleField ? labelFor(toggleField) : undefined;
            const linked = renderLinked(field);
            return <div className={`generation-prompt ${emphasis}${namedContent ? " is-named" : ""}${disabledInput ? " is-disabled" : ""}${collapsedByToggle ? " is-collapsed" : ""}`} key={field.name}>
              {(namedContent || toggleField) && <div className="generation-prompt-label">
                <span className="generation-prompt-heading">
                  <span>{heading}</span>
                  {collapsedByToggle
                    ? toggleField?.name === "autoGenerateText" && <small className="generation-prompt-auto-hint">{t("composer.autoGenerated")}</small>
                    : !field.required && <small className="generation-prompt-optional">{t("composer.optional")}</small>}
                </span>
                {toggleField && <span className="generation-inline-toggle">
                  <span>{toggleLabel}</span>
                  <SwitchControl compact checked={toggleOn} disabled={busy} label={toggleLabel ?? toggleField.name}
                    onChange={next => void write(toggleField, next ? "true" : "false", revision).catch(() => {})}/>
                </span>}
              </div>}
              <AnimatePresence initial={false}>{!collapsedByToggle && <motion.div key="field" className="generation-prompt-collapse" {...expandMotion(reduced)}>
                {linked ?? <div className="graph-reference-input">
                  <DraftField label={heading} value={stringValue(field)} revision={revision} multiline disabled={disabledInput}
                    placeholder={field.placeholder} onSave={(next, at) => write(field, next, at)}/>
                </div>}
              </motion.div>}</AnimatePresence>
            </div>;
          })}
        </div>}

        {!model && <p className="canvas-error-text">{t("composer.modelUnavailable")}</p>}
      </div>
    </div>

    <footer>
      <div className="generation-footer-main">
        <div className="generation-controls">
          <ModelPicker value={node.recipe.model} options={models.map(item => ({ value: item.id, label: item.title }))}
            disabled={busy} side="top" onChange={id => void chooseModel(id)}/>
          <GenerationSettings menuSide="top" disabled={busy} revision={revision} items={toSettingItems(layout.bar)}
            onChange={handleSettingChange} onSave={handleSettingSave}/>
          {layout.extra.length > 0 && <button type="button"
            className={`setting-select-quiet generation-more-trigger${extraOpen ? " is-open" : ""}`}
            aria-expanded={extraOpen} onClick={() => setExtraOpen(open => !open)}>
            <span>{t("composer.more")}</span>
            <ChevronDown size={13} className={`generation-more-chevron${extraOpen ? " is-open" : ""}`} aria-hidden="true"/>
          </button>}
        </div>
        {model && <GenerationActions node={node} catalog={catalog} busy={busy} refresh={refresh}/>}
      </div>
    </footer>

    <AnimatePresence initial={false}>{extraOpen && layout.extra.length > 0 && (
      <motion.div ref={extraTrayRef} key="extra-tray" className="generation-footer-extra-tray" {...heightExpandMotion(reduced)}>
        <div className="generation-footer-extra">
          <GenerationSettings showLabel menuSide="bottom" disabled={busy} revision={revision} items={toSettingItems(layout.extra)}
            onChange={handleSettingChange} onSave={handleSettingSave}/>
        </div>
      </motion.div>
    )}</AnimatePresence>

    {switching && <Dialog title={t("composer.switchModelTitle")} close={() => setSwitching(undefined)}>
      <div className="canvas-dialog-form">
        <p>{t("composer.switchModelWarning")}</p>
        <ul>{switching.links.map(name => <li key={name}>{fieldsByName.get(name)?.label ?? fieldLabel(name)}</li>)}</ul>
        <div className="canvas-dialog-actions">
          <button type="button" className="button" disabled={busy} onClick={() => setSwitching(undefined)}>{t("common.cancel")}</button>
          <button type="button" className="button primary" disabled={busy} onClick={() => {
            void switchModel(switching.model, switching.revision).then(() => setSwitching(undefined)).catch(session.report);
          }}>{t("composer.switchConfirm")}</button>
        </div>
      </div>
    </Dialog>}
  </motion.section>;
}
