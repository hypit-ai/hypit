import { useCallback, useRef, useState } from "react";
import { Menu } from "@base-ui/react/menu";
import { Popover } from "@base-ui/react/popover";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { AudioLines, Dices, FolderOpen, GitBranch, GripVertical, Maximize2, Minimize2, Minus, MousePointer2, Plus, Settings2, Unlink, Upload, X } from "lucide-react";
import type {
  CanvasCommand, CanvasDocument, CanvasExtendedFieldItem, CanvasExtendedItem, CanvasNode, CanvasValue,
} from "@hypit/canvas";
import type { JsonValue } from "@hypit/execution";
import type { CanvasModel } from "../protocol.js";
import { NodePanel } from "./NodePanel.js";
import { MediaPicker } from "./MediaPicker.js";
import { ModelPicker } from "./ModelPicker.js";
import { GenerationActions } from "./GenerationActions.js";
import { GenerationSettings, optionLabel, type GenerationSetting } from "./GenerationSettings.js";
import { expandMotion, popupMotion } from "./motion.js";
import { fieldLabel, mediaName, MediaPreview, MediaThumbnail, modelCategory, usePreview } from "./presentation.js";
import { commit, currentSelection, importMedia, observe, refreshCatalog, report, useCanvasSession, type Recipe } from "./session.js";
import { Dialog, DraftField, IconButton, Picker, t } from "./ui.js";
import { activeFields, inputCommand, modelThrough, nodeTitle, values, type Catalog, type Field } from "./wiring.js";

const labelFor = (field: Field, explicit?: string) => explicit ?? field.label ?? fieldLabel(field.name);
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
  const origin = "from" in source ? board.nodes.find(candidate => candidate.id === source.from.node) : undefined;
  const selection = "from" in source ? currentSelection(board.results[source.from.node]?.current) : undefined;
  const { resource } = usePreview(origin?.id ?? "", selection, !!origin && (!("recipe" in origin) || selection !== undefined));
  if ("media" in source) return <MediaThumbnail path={source.media.path} title={label}/>;
  return <span className="reference-thumbnail" aria-label={label}>{resource && !resource.mediaType.startsWith("audio/")
    ? <MediaPreview resource={resource} title={label}/> : <GitBranch size={16}/>}</span>;
}

function ReferenceSourceTrigger({ node, field, catalog, revision, pick, busy, replace = false, trigger, onError, onUploading }: {
  node: Recipe; field: Field; catalog: Catalog; revision: string;
  pick: (target: PickTarget) => void; busy: boolean; replace?: boolean;
  trigger: React.ReactNode; onError: (message: string) => void; onUploading: (state: boolean) => void;
}) {
  const [library, setLibrary] = useState(false);
  const [uploading, setUploading] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const locked = useRef(false);
  const refs = values(node.recipe.inputs[field.name]);
  const list = field.kind === "resources" && !replace;
  const remaining = replace ? 1 : list ? (field.maxItems ?? Infinity) - refs.length : refs.length ? 0 : 1;

  async function add(items: CanvasValue[]) {
    if (!items.length || items.length > remaining) throw new Error(t("Too many references for this input.", "选择的素材超过此输入的剩余容量。"));
    const command = list
      ? inputCommand(node.id, field.name, { items: [...refs, ...items] })
      : inputCommand(node.id, field.name, items[0]!);
    await commit([command], revision);
  }

  async function upload(files: File[]) {
    if (locked.current || !files.length) return;
    if (files.length > remaining) { onError(t(`Select at most ${remaining} file(s).`, `最多还能选择 ${remaining} 个文件。`)); return; }
    locked.current = true; setUploading(true); onUploading(true); onError("");
    try {
      const imported = await Promise.all(files.map(file => importMedia(file)));
      await refreshCatalog();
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
            <FolderOpen size={15}/><span>{t("Choose from Project Media", "从项目素材选择")}</span>
          </Menu.Item>
          <Menu.Item className="dropdown-item" onClick={() => { onError(""); fileInput.current?.click(); }}>
            <Upload size={15}/><span>{t("Import local file", "导入本地文件")}</span>
          </Menu.Item>
          <Menu.Item className="dropdown-item" onClick={() => {
            onError("");
            pick({ node: node.id, field: field.name });
          }}>
            <MousePointer2 size={15}/><span>{t("Select from canvas", "从画布选择")}</span>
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
      confirmLabel={replace ? t("Replace reference", "替换素材") : t("Add reference", "添加参考")}
      close={() => setLibrary(false)}
      onConfirm={items => add(items.map(item => ({ media: item.reference })))}/>}
  </>;
}

type ResolvedMediaSlot = {
  readonly field: Field;
  readonly label: string;
};

function ReferenceFieldGroup({ node, slot, board, catalog, revision, locate, pick, busy, missing }: {
  node: Recipe; slot: ResolvedMediaSlot; board: CanvasDocument; catalog: Catalog; revision: string;
  locate: (id: string) => void; pick: (target: PickTarget) => void; busy: boolean; missing: boolean;
}) {
  const { field, label } = slot;
  const [dragging, setDragging] = useState<number>();
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState("");
  const refs = values(node.recipe.inputs[field.name]);
  const list = field.kind === "resources";
  const isAudioSlot = field.media === "audio";
  const remaining = list ? (field.maxItems ?? Infinity) - refs.length : refs.length ? 0 : 1;
  const bindingLabel = (source: CanvasValue) => "media" in source ? mediaName(source.media.path)
    : "from" in source ? (() => {
      const origin = board.nodes.find(candidate => candidate.id === source.from.node);
      return origin ? nodeTitle(origin, catalog.models) : source.from.node;
    })() : "";

  const writeList = (items: readonly CanvasValue[]) =>
    void commit([inputCommand(node.id, field.name, items.length ? { items } : undefined)], revision).catch(() => {});
  const remove = (index: number) => list ? writeList(refs.filter((_, item) => item !== index))
    : void commit([inputCommand(node.id, field.name)], revision).catch(() => {});
  const move = (from: number, to: number) => {
    if (from === to) return;
    const next = [...refs];
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved!);
    writeList(next);
  };

  return <div className={`generation-reference-group${isAudioSlot ? " is-audio" : ""}${missing ? " is-missing" : ""}`}>
    <span className="generation-reference-label">
      <span>{label}</span>
      {list && <span className="canvas-reference-capacity" role="status">{uploading ? t("Importing…", "导入中…")
        : field.maxItems === undefined ? `${refs.length}` : `${refs.length} / ${field.maxItems}`}</span>}
      {!list && uploading && <span className="canvas-reference-capacity" role="status">{t("Importing…", "导入中…")}</span>}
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
            </button> : <ReferenceSourceTrigger node={node} field={field} catalog={catalog} revision={revision}
              pick={pick} busy={busy} replace onError={setError} onUploading={setUploading}
              trigger={<Menu.Trigger className="generation-audio-chip-main" title={t(`Replace ${name}`, `点击替换：${name}`)} disabled={busy || uploading}>
                <AudioLines size={13} aria-hidden="true"/>
                <span className="generation-audio-chip-name">{name}</span>
              </Menu.Trigger>}/>}
            <button type="button" className="generation-audio-chip-remove" aria-label={t("Remove reference", "移除参考") + " " + name}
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
          </button> : <ReferenceSourceTrigger node={node} field={field} catalog={catalog} revision={revision}
            pick={pick} busy={busy} replace onError={setError} onUploading={setUploading}
            trigger={<Menu.Trigger className="generation-reference-preview" title={t(`Replace ${name}`, `点击替换：${name}`)} disabled={busy || uploading}>
              <BindingTile source={source} label={name} board={board}/>
            </Menu.Trigger>}/>}
          {list && refs.length > 1 && <span className="generation-reference-grip" aria-hidden="true"><GripVertical size={12}/></span>}
          <button type="button" className="generation-reference-remove" aria-label={t("Remove reference", "移除参考") + " " + name}
            disabled={busy} onClick={event => { event.stopPropagation(); remove(index); }}><X size={11}/></button>
        </span>;
      })}
      {remaining > 0 && <ReferenceSourceTrigger node={node} field={field} catalog={catalog} revision={revision}
        pick={pick} busy={busy} onError={setError} onUploading={setUploading}
        trigger={isAudioSlot
          ? <Menu.Trigger className="generation-audio-add" aria-label={label} title={label} disabled={busy || uploading}>
              <Plus size={14} aria-hidden="true"/>
              <span>{refs.length ? t("Add audio", "添加音频") : t("Choose audio", "选择音频")}</span>
            </Menu.Trigger>
          : <Menu.Trigger className="generation-reference-add" aria-label={label} title={label} disabled={busy || uploading}>
              <Plus size={18}/>
            </Menu.Trigger>}/>}
    </div>
    {error && <span className="canvas-reference-error" role="alert">{error}</span>}
  </div>;
}

function SurfaceMediaBar({ node, slots, board, catalog, revision, locate, pick, busy, missingInputs }: {
  node: Recipe; slots: readonly ResolvedMediaSlot[]; board: CanvasDocument; catalog: Catalog; revision: string;
  locate: (id: string) => void; pick: (target: PickTarget) => void; busy: boolean; missingInputs: ReadonlySet<string>;
}) {
  if (!slots.length) return null;
  return <div className="generation-reference-groups">
    {slots.map(slot => <ReferenceFieldGroup key={slot.field.name} node={node} slot={slot}
      board={board} catalog={catalog} revision={revision} missing={missingInputs.has(slot.field.name)}
      locate={locate} pick={pick} busy={busy}/>)}
  </div>;
}

function SwitchControl({ checked, disabled, label, compact = false, onChange }: {
  checked: boolean; disabled: boolean; label: string; compact?: boolean; onChange: (next: boolean) => void;
}) {
  return <button type="button" role="switch" aria-checked={checked} aria-label={label} disabled={disabled}
    className={`canvas-switch${checked ? " is-checked" : ""}${compact ? " is-sm" : ""}`}
    onClick={() => onChange(!checked)}>
    <span className="canvas-switch-thumb" aria-hidden="true"/>
  </button>;
}

function mediaOptions(node: Exclude<CanvasNode, Recipe>, catalog: Catalog) {
  const paths = [...new Set([node.media.path, ...catalog.media.entries.filter(entry => entry.state === "available").map(entry => entry.reference.path)])];
  return paths.map(path => ({ value: path, label: mediaName(path) }));
}

function MediaInspector({ node, catalog, revision, close }: {
  node: Exclude<CanvasNode, Recipe>; catalog: Catalog; revision: string; close: () => void;
}) {
  const reduced = useReducedMotion();
  const name = nodeTitle(node, catalog.models);
  return <motion.section className="generation-composer graph-inspector" aria-label={name}
    style={{ transformOrigin: "var(--node-panel-origin)" }} {...popupMotion(reduced, .92)}>
    <header>
      <strong>{name}</strong>
      <div className="generation-composer-actions">
        <IconButton label={t("Close", "关闭")} onClick={close}><X size={15}/></IconButton>
      </div>
    </header>
    <div className="canvas-inspector-scroll">
      <label className="canvas-inspector-field"><span>{t("Media asset", "项目素材")}</span>
        <Picker label={t("Media asset", "项目素材")} value={node.media.path} options={mediaOptions(node, catalog)}
          onChange={path => void commit([{ kind: "node.set-media", node: node.id, media: { path } }], revision).catch(() => {})}/>
      </label>
    </div>
  </motion.section>;
}

export function Composer({ node, board, catalog, revision, busy, suspended, sidePanelOpen = false, close, locate, pick, refresh }: {
  node: CanvasNode; board: CanvasDocument; catalog: Catalog; revision: string; busy: boolean; suspended: boolean;
  sidePanelOpen?: boolean; close: () => void; locate: (id: string) => void; pick: (target: PickTarget) => void; refresh: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  return <NodePanel nodeId={node.id} suspended={suspended} expanded={expanded} sidePanelOpen={sidePanelOpen}>{!("recipe" in node)
    ? <MediaInspector node={node} catalog={catalog} revision={revision} close={close}/>
    : <RecipeComposer node={node} board={board} catalog={catalog} revision={revision} busy={busy}
      close={close} locate={locate} pick={pick} refresh={refresh} expanded={expanded} setExpanded={setExpanded}/>}</NodePanel>;
}

function RecipeComposer({ node, board, catalog, revision, busy, close, locate, pick, refresh, expanded, setExpanded }: {
  node: Recipe; board: CanvasDocument; catalog: Catalog; revision: string; busy: boolean;
  close: () => void; locate: (id: string) => void; pick: (target: PickTarget) => void; refresh: () => void;
  expanded: boolean; setExpanded: (next: boolean) => void;
}) {
  const [advanced, setAdvanced] = useState(false);
  // Inputs the latest quote reports as missing; editing them highlights the field itself.
  const [missingInputs, setMissingInputs] = useState<ReadonlySet<string>>(() => new Set());
  // The quote effect reports needs on every new receipt, so this stays one callback for the Composer's lifetime.
  const applyNeeds = useCallback((next: readonly string[]) => {
    setMissingInputs(current => {
      const fields = new Set(next);
      return fields.size === current.size && [...fields].every(name => current.has(name)) ? current : fields;
    });
  }, []);
  const [switching, setSwitching] = useState<{ model: CanvasModel; revision: string; links: string[] }>();
  const reduced = useReducedMotion();
  const { targets } = useCanvasSession();
  const listed = catalog.models.find(item => item.id === node.recipe.model);
  const model = listed && modelThrough(listed, catalog, targets[node.id]);
  const category = modelCategory(model)?.id;
  const fields = model ? activeFields(node, model) : [];
  const fieldsByName = new Map(fields.map(field => [field.name, field]));

  // 1. Surface Media Tree: slots follow the fields the current recipe keeps active, so a mode-gated input appears only in that mode.
  const mediaSlots: ResolvedMediaSlot[] = (model?.presentation.surface.media ?? []).flatMap(item => {
    const active = fieldsByName.get(item.field);
    return active ? [{ field: active, label: labelFor(active, item.label) }] : [];
  });

  // 2. Surface Content Tree (single unlabeled or multi named textareas with optional inline switch)
  const contentBlocks = (model?.presentation.surface.content ?? []).flatMap(block => {
    const field = fieldsByName.get(block.field);
    if (!field) return [];
    const toggleField = block.toggle ? fieldsByName.get(block.toggle.field) : undefined;
    return [{ block, field, toggleField }];
  });
  const namedContent = contentBlocks.length > 1;

  // 3. Surface Quick Bar Tree (select / segmented / toggle / number)
  const barItems = (model?.presentation.surface.bar ?? []).flatMap(item => {
    const field = fieldsByName.get(item.field);
    return field ? [{ item, field }] : [];
  });

  // 4. Extended Parameter Tree (sections & single/multi-column rows, filtered to active fields)
  const extendedSections = (model?.presentation.extended ?? []).flatMap(section => {
    const items: CanvasExtendedItem[] = [];
    for (const entry of section.items) {
      if ("row" in entry) {
        const activeRow = entry.row.filter(child => fieldsByName.has(child.field));
        if (activeRow.length > 0) items.push({ row: activeRow });
      } else if (fieldsByName.has(entry.field)) {
        items.push(entry);
      }
    }
    return items.length > 0 ? [{ ...section, items }] : [];
  });

  const stringValue = (field: Field) => {
    const binding = node.recipe.inputs[field.name];
    return binding && "value" in binding ? String(binding.value ?? "") : String(field.default ?? "");
  };
  const boolValue = (field: Field) => {
    const binding = node.recipe.inputs[field.name];
    if (binding && "value" in binding) return binding.value === true;
    return field.default === true;
  };

  const choicesForField = (field: Field): readonly string[] | undefined => {
    if (field.choices) return field.choices;
    if (field.numberChoices) return field.numberChoices.map(String);
    if (field.kind === "boolean") return ["true", "false"];
    if (field.range && field.step === 1) {
      const count = field.range[1] - field.range[0] + 1;
      if (count > 0 && count <= 32) {
        return Array.from({ length: count }, (_, index) => String(field.range![0] + index));
      }
    }
    return undefined;
  };

  const labelsForField = (field: Field): Readonly<Record<string, string>> => {
    if (field.kind === "boolean") return { true: t("Yes", "是"), false: t("No", "否") };
    return field.choiceLabels ?? {};
  };

  const barSetting = (item: { item: CanvasModel["presentation"]["surface"]["bar"][number]; field: Field }): GenerationSetting => {
    const { item: spec, field } = item;
    const choices = choicesForField(field);
    return {
      field: field.name,
      control: spec.control,
      label: labelFor(field, spec.label),
      value: stringValue(field),
      ...(field.kind === "boolean" ? { boolValue: boolValue(field) } : {}),
      ...(choices === undefined ? {} : { values: choices, clearable: field.default === undefined && !field.required }),
      labels: labelsForField(field),
      ...(field.unit === undefined ? {} : { unit: field.unit }),
      ...(field.disabled ? { disabled: true } : {}),
    };
  };

  const tip = nodeTitle(node, catalog.models);
  const models = [...new Map([
    ...catalog.palette.filter(candidate => candidate.media === (category ?? node.media)),
    ...(model ? [model] : []),
  ].map(candidate => [candidate.id, candidate])).values()];

  const write = async (field: Field, input: string, at?: string) => {
    let next: JsonValue | undefined = input === "" ? undefined : input;
    if (field.kind === "number" && next !== undefined) {
      next = Number(next);
      if (!Number.isFinite(next)) throw new Error(t("Enter a valid number.", "请输入有效数值。"));
    }
    if (field.kind === "boolean" && next !== undefined) next = input === "true";
    await commit([inputCommand(node.id, field.name, next === undefined ? undefined : { value: next })], at);
  };

  const switchModel = (next: CanvasModel, at: string) =>
    commit([{ kind: "node.set-model", node: node.id, model: next.id }], at);

  const chooseModel = async (id: string) => {
    const chosen = models.find(item => item.id === id);
    if (!chosen || chosen.id === node.recipe.model) return;
    try {
      const change = await observe({ kind: "model-change", node: node.id, model: chosen.id });
      if (change.kind !== "model-change") return;
      const links = change.dropped.filter(name => values(node.recipe.inputs[name]).some(item => "from" in item));
      if (links.length) setSwitching({ model: chosen, revision: change.revision, links });
      else await switchModel(chosen, change.revision);
    } catch (error) { report(error); }
  };

  const renderLinked = (field: Field) => {
    const currentBinding = node.recipe.inputs[field.name];
    const linked = currentBinding && "from" in currentBinding ? currentBinding.from : undefined;
    if (!linked) return undefined;
    return <div className="graph-reference-input">
      <button type="button" className="button" onClick={() => locate(linked.node)}><GitBranch size={13}/>{linked.node}</button>
      <IconButton label={t("Disconnect reference", "断开引用")} onClick={() => void commit([inputCommand(node.id, field.name)], revision).catch(() => {})}><Unlink size={13}/></IconButton>
    </div>;
  };

  const renderExtendedControl = (spec: CanvasExtendedFieldItem) => {
    const field = fieldsByName.get(spec.field);
    if (!field) return null;
    const label = labelFor(field, spec.label);
    const isDisabled = busy || Boolean(field.disabled);
    const linked = renderLinked(field);

    if (spec.control === "switch") {
      const checked = boolValue(field);
      return <div key={field.name} className="canvas-extended-switch-row">
        <span className="canvas-extended-label">{label}</span>
        {linked ?? <SwitchControl checked={checked} disabled={isDisabled} label={label}
          onChange={next => void write(field, next ? "true" : "false", revision).catch(() => {})}/>}
      </div>;
    }

    const choices = choicesForField(field);
    const labels = labelsForField(field);
    const currentVal = stringValue(field);

    const body = linked ?? (() => {
      if (spec.control === "segmented" && choices && choices.length > 0) {
        return <div className="canvas-segmented" role="group" aria-label={label}>
          {choices.map(option => {
            const active = currentVal === option;
            return <button key={option} type="button" disabled={isDisabled} aria-pressed={active}
              onClick={() => { if (!active) void write(field, option, revision).catch(() => {}); }}>
              {optionLabel({ labels, ...(field.unit ? { unit: field.unit } : {}) }, option)}
            </button>;
          })}
        </div>;
      }

      if (spec.control === "stepper" && field.range) {
        const [min, max] = field.range;
        const step = field.step ?? 1;
        const num = Number(currentVal);
        const safe = Number.isFinite(num) ? num : min;
        const move = (delta: number) => {
          const next = Math.min(max, Math.max(min, safe + delta));
          if (next !== safe) void write(field, String(next), revision).catch(() => {});
        };
        return <div className="canvas-stepper">
          <button type="button" className="canvas-stepper-button" disabled={isDisabled || safe <= min}
            aria-label={t(`Decrease ${label}`, `减少${label}`)} onClick={() => move(-step)}><Minus size={12}/></button>
          <span className="canvas-stepper-value" role="status">{optionLabel({ labels, ...(field.unit ? { unit: field.unit } : {}) }, String(safe))}</span>
          <button type="button" className="canvas-stepper-button" disabled={isDisabled || safe >= max}
            aria-label={t(`Increase ${label}`, `增加${label}`)} onClick={() => move(step)}><Plus size={12}/></button>
        </div>;
      }

      if (spec.control === "select" && choices) {
        const options = choices.map(option => ({
          value: option,
          label: optionLabel({ labels, ...(field.unit ? { unit: field.unit } : {}) }, option),
        }));
        const clearable = field.default === undefined && !field.required;
        return <Picker label={label} value={currentVal} disabled={isDisabled}
          options={clearable ? [{ value: "", label: t("Default", "默认") }, ...options] : options}
          onChange={next => void write(field, next, revision).catch(() => {})}/>;
      }

      if (spec.control === "slider" && field.range) {
        const [min, max] = field.range;
        const step = field.step ?? 1;
        const num = Number(currentVal);
        const safe = Number.isFinite(num) ? num : min;
        return <div className="canvas-slider-row">
          <input type="range" min={min} max={max} step={step} value={safe} disabled={isDisabled} aria-label={label}
            onChange={event => void write(field, event.currentTarget.value, revision).catch(() => {})}/>
          <span className="canvas-slider-value">{safe}{field.unit ? ` ${field.unit}` : ""}</span>
        </div>;
      }

      if (spec.control === "number") {
        const randomize = () => {
          const [min, max] = field.range ?? [0, 2_147_483_647];
          const low = Math.max(0, min);
          const randomSeed = Math.floor(low + Math.random() * Math.max(1, max - low));
          void write(field, String(randomSeed), revision).catch(() => {});
        };
        return <div className="canvas-number-row">
          <DraftField label={label} value={currentVal} revision={revision} numeric disabled={isDisabled}
            placeholder={spec.placeholder} onSave={(next, at) => write(field, next, at)}/>
          {spec.randomizable && <IconButton label={t("Randomize", "随机生成")} disabled={isDisabled} onClick={randomize}>
            <Dices size={14}/>
          </IconButton>}
        </div>;
      }

      if (spec.control === "color") {
        return <div className="canvas-color-row">
          <input type="color" className="canvas-color-swatch" disabled={isDisabled} aria-label={label}
            value={/^#[0-9a-f]{6}$/iu.test(currentVal) ? currentVal : "#000000"}
            onChange={event => void write(field, event.currentTarget.value, revision).catch(() => {})}/>
          <DraftField label={label} value={currentVal} revision={revision} disabled={isDisabled}
            placeholder={spec.placeholder ?? "#000000"} onSave={(next, at) => write(field, next, at)}/>
        </div>;
      }

      if (spec.control === "readout") {
        return <span className="canvas-readout">{currentVal || "—"}</span>;
      }

      return <DraftField label={label} value={currentVal} revision={revision}
        multiline={spec.control === "multiline"} disabled={isDisabled}
        placeholder={spec.placeholder} onSave={(next, at) => write(field, next, at)}/>;
    })();

    return <div key={field.name} className={`canvas-extended-field${missingInputs.has(field.name) ? " is-missing" : ""}`}>
      <span className="canvas-extended-label">{label}</span>
      {body}
    </div>;
  };

  return <motion.section className={`generation-composer${expanded ? " is-expanded" : ""}`} aria-label={tip}
    onKeyDown={event => {
      if (!expanded || event.defaultPrevented || event.key !== "Escape") return;
      event.stopPropagation(); setExpanded(false);
    }}
    style={{ transformOrigin: "var(--node-panel-origin)" }} {...popupMotion(reduced, .94)}>
    <div className="generation-composer-corner-actions">
      {contentBlocks.length > 0 && <IconButton label={expanded ? t("Collapse editor", "收起编辑区") : t("Expand editor", "展开编辑区")}
        aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? <Minimize2 size={14}/> : <Maximize2 size={14}/>}</IconButton>}
      <IconButton label={t("Close", "关闭")} onClick={close}><X size={14}/></IconButton>
    </div>
    <div className="generation-composer-scroll">
      <div className="generation-compose-form">
        <SurfaceMediaBar node={node} slots={mediaSlots} board={board} catalog={catalog} revision={revision} locate={locate} pick={pick} busy={busy} missingInputs={missingInputs}/>

        {contentBlocks.length > 0 && <div className={`generation-text-blocks${namedContent ? " is-multi" : ""}${mediaSlots.length === 0 ? " no-media" : ""}`}>
          {contentBlocks.map(({ block, field, toggleField }) => {
            const toggleOn = toggleField ? boolValue(toggleField) : false;
            const disabledInput = Boolean(field.disabled);
            const collapsedByToggle = Boolean(toggleField) && disabledInput;
            const heading = labelFor(field, block.label);
            const toggleLabel = block.toggle?.label ?? (toggleField ? labelFor(toggleField) : undefined);
            const placeholder = block.placeholder;
            const emphasis = block.emphasis ?? (contentBlocks.length === 1 ? "primary" : "secondary");
            const linked = renderLinked(field);
            return <div className={`generation-prompt ${emphasis}${namedContent ? " is-named" : ""}${disabledInput ? " is-disabled" : ""}${collapsedByToggle ? " is-collapsed" : ""}${missingInputs.has(field.name) ? " is-missing" : ""}`} key={field.name}>
              {(namedContent || toggleField) && <div className="generation-prompt-label">
                <span className="generation-prompt-heading">
                  <span>{heading}</span>
                  {collapsedByToggle
                    ? <small className="generation-prompt-auto-hint">{t("Auto-generated", "已自动生成")}</small>
                    : !field.required && <small className="generation-prompt-optional">{t("Optional", "可选")}</small>}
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
                    placeholder={placeholder} onSave={(next, at) => write(field, next, at)}/>
                </div>}
              </motion.div>}</AnimatePresence>
            </div>;
          })}
        </div>}

        {!model && <p className="canvas-error-text">{t("No connected Execution Environment describes this model.", "已连接的执行环境中没有这个模型。")}</p>}
      </div>
    </div>

    <footer>
      <div className="generation-controls">
        <ModelPicker value={node.recipe.model} options={models.map(item => ({ value: item.id, label: item.title }))}
          disabled={busy} onChange={id => void chooseModel(id)}/>
        <GenerationSettings disabled={busy} revision={revision}
          settings={barItems.map(entry => {
            const linked = renderLinked(entry.field);
            return linked ? { field: entry.field.name, binding: linked } : barSetting(entry);
          })}
          onChange={(name, next) => {
            const field = fieldsByName.get(name);
            if (field) void write(field, next, revision).catch(() => {});
          }}
          onSave={(name, next, at) => {
            const field = fieldsByName.get(name);
            return field ? write(field, next, at) : Promise.resolve();
          }}/>
        {extendedSections.length > 0 && <Popover.Root modal={false} open={advanced} onOpenChange={setAdvanced}>
          <Popover.Trigger className="icon-button" aria-label={t("More settings", "更多设置")}
            title={t("More settings", "更多设置")}><Settings2 size={15}/></Popover.Trigger>
          <Popover.Portal><Popover.Positioner className="dropdown-positioner" side="top" align="end" sideOffset={6} collisionPadding={12}>
            <Popover.Popup className="dropdown-content generation-settings" aria-label={t("More settings", "更多设置")}>
              <Popover.Title className="generation-settings-title">{t("More settings", "更多设置")}</Popover.Title>
              <div className="generation-settings-sections">
                {extendedSections.map(section => <div key={section.id} className="generation-settings-group">
                  {section.label && <strong className="generation-settings-heading">{section.label}</strong>}
                  <div className="canvas-extended-items">
                    {section.items.map((item, idx) => "row" in item
                      ? <div key={`row-${idx}`} className="canvas-extended-row" style={{ gridTemplateColumns: `repeat(${item.row.length}, minmax(0, 1fr))` }}>
                          {item.row.map(renderExtendedControl)}
                        </div>
                      : renderExtendedControl(item))}
                  </div>
                </div>)}
              </div>
            </Popover.Popup>
          </Popover.Positioner></Popover.Portal>
        </Popover.Root>}
      </div>
      {model && <GenerationActions node={node} catalog={catalog} busy={busy} refresh={refresh}
        onNeeds={applyNeeds}/>}
    </footer>

    {switching && <Dialog title={t("Switch model", "切换模型")} close={() => setSwitching(undefined)}>
      <div className="canvas-dialog-form">
        <p>{t("These references are not supported by the selected model and will be removed:", "所选模型不支持以下引用，切换后将移除：")}</p>
        <ul>{switching.links.map(name => <li key={name}>{fieldsByName.get(name)?.label ?? fieldLabel(name)}</li>)}</ul>
        <div className="canvas-dialog-actions">
          <button type="button" className="button" disabled={busy} onClick={() => setSwitching(undefined)}>{t("Cancel", "取消")}</button>
          <button type="button" className="button primary" disabled={busy} onClick={() => {
            void switchModel(switching.model, switching.revision).then(() => setSwitching(undefined)).catch(report);
          }}>{t("Switch", "切换")}</button>
        </div>
      </div>
    </Dialog>}
  </motion.section>;
}
