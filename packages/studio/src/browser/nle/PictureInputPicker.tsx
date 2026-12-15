import { Popover } from "@base-ui/react/popover";
import type { NlePictureFit } from "@hypit/nle";
import type { NleInspectorPictureInput, NleInspectorPictureInputEdit } from "@hypit/nle/surface";
import { ArrowLeft, Check, ChevronDown, ChevronRight } from "lucide-react";
import { useContext, useEffect, useRef, useState } from "react";
import { NumberField, Row } from "./controls.js";
import { useNleT } from "./i18n.js";
import { ProjectAssetsContext } from "./draft-context.js";
import { InspectorButtonGroup } from "./InspectorButtonGroup.js";

type PickerView = "choose" | "adjust";

const fitValues: readonly NlePictureFit[] = ["fill", "contain", "cover"];

export function PictureInputPicker({
  label,
  input,
  disabled,
  allowClear = true,
  onEdit,
}: {
  readonly label: string;
  readonly input: NleInspectorPictureInput;
  readonly disabled: boolean;
  readonly allowClear?: boolean;
  readonly onEdit: (edit: NleInspectorPictureInputEdit) => void | Promise<void>;
}) {
  const t = useNleT();
  const assets = useContext(ProjectAssetsContext);
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<PickerView>("choose");
  const [query, setQuery] = useState("");
  const [writing, setWriting] = useState(false);
  const [failure, setFailure] = useState<string>();
  const search = useRef<HTMLInputElement>(null);

  const mediaOptions = assets.filter(entry =>
    entry.state === "available" && (entry.kind === "picture" || entry.kind === "audiovisual"));
  const current = input.current;
  const currentMissingMedia = current?.source === "media"
    && !mediaOptions.some(entry => entry.id === current.target);
  const currentCatalogEntry = current?.source === "media"
    ? assets.find(entry => entry.id === current.target)
    : undefined;
  const busy = disabled || writing;

  useEffect(() => {
    if (open && view === "choose") search.current?.focus();
  }, [open, view]);

  useEffect(() => {
    if (current === null && view === "adjust") setView("choose");
  }, [current, view]);

  function show(next: PickerView) {
    setQuery("");
    setFailure(undefined);
    setView(next);
  }

  async function submit(edit: NleInspectorPictureInputEdit, closeAfter = false) {
    if (busy) return;
    setWriting(true);
    setFailure(undefined);
    try {
      await onEdit(edit);
      if (closeAfter) setOpen(false);
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error));
    } finally {
      setWriting(false);
    }
  }

  const resolveCurrentLabel = (): { readonly display: string; readonly title?: string } => {
    if (current === null) return { display: t("inspector.notSelected") };
    if (current.source === "signal") {
      const match = input.signals.find(entry => entry.id === current.target);
      const name = match?.label ?? current.target;
      return { display: name, title: `${t("inspector.pictureInput.group.signal")} · ${name}` };
    }
    if (current.source === "media") {
      const match = mediaOptions.find(entry => entry.id === current.target);
      const name = match?.name ?? currentCatalogEntry?.name ?? current.target.split("/").at(-1) ?? current.target;
      return currentMissingMedia
        ? { display: `${name} (${t("inspector.pictureInput.missing")})`, title: `${current.target} · ${t("inspector.pictureInput.missing")}` }
        : { display: name, title: current.target };
    }
    const match = input.compositions.find(entry => entry.id === current.target);
    const name = match?.label ?? current.target;
    return { display: name, title: `${t("inspector.pictureInput.group.composition")} · ${name}` };
  };

  const term = query.trim().toLowerCase();
  const matchingSignals = input.signals.filter(entry =>
    entry.label.toLowerCase().includes(term) || entry.id.toLowerCase().includes(term));
  const matchingMedia = mediaOptions.filter(entry =>
    entry.name.toLowerCase().includes(term) || entry.id.toLowerCase().includes(term));
  const missingMediaMatches = currentMissingMedia && current !== null && (
    term === ""
    || current.target.toLowerCase().includes(term)
    || (currentCatalogEntry?.name.toLowerCase().includes(term) ?? false)
  );
  const matchingCompositions = input.compositions.filter(entry =>
    entry.label.toLowerCase().includes(term) || entry.id.toLowerCase().includes(term));
  const hasAnyMatches = matchingSignals.length > 0 || matchingMedia.length > 0 || missingMediaMatches || matchingCompositions.length > 0;

  const currentFit: NlePictureFit = current?.fit ?? input.defaultFit;
  const cropLeftPct = Number(((current?.cropLeft ?? 0) * 100).toFixed(2));
  const cropRightPct = Number(((current?.cropRight ?? 0) * 100).toFixed(2));
  const cropTopPct = Number(((current?.cropTop ?? 0) * 100).toFixed(2));
  const cropBottomPct = Number(((current?.cropBottom ?? 0) * 100).toFixed(2));
  const hasCustomFitOrCrop = current !== null && (
    currentFit !== input.defaultFit
    || cropLeftPct > 0 || cropRightPct > 0 || cropTopPct > 0 || cropBottomPct > 0
  );

  const currentLabel = resolveCurrentLabel();

  return <Popover.Root open={open} onOpenChange={next => {
    if (next) show("choose");
    setOpen(next);
  }}>
    <Popover.Trigger className="nle-font-trigger nle-select-field select-trigger dropdown-trigger" data-field-size="long"
      aria-label={label} disabled={disabled && !open}>
      <span className="select-value" title={currentLabel.title}>{currentLabel.display}</span>
      <span className="dropdown-chevron"><ChevronDown size={14}/></span>
    </Popover.Trigger>
    <Popover.Portal>
      <Popover.Positioner className="dropdown-positioner" align="end" sideOffset={6} collisionPadding={12}>
        <Popover.Popup className="dropdown-content nle-picker-popup" aria-label={label} initialFocus={search} data-dropdown-content="">
          {view === "choose" ? <>
            <input ref={search} className="nle-picker-input nle-font-search" aria-label={t("inspector.pictureInput.search")}
              placeholder={t("inspector.pictureInput.search")} value={query} onChange={event => setQuery(event.target.value)}/>
            <div className="nle-picker-scroll">
              {allowClear && term === "" && <button type="button" className="nle-picker-choice" disabled={busy}
                aria-current={current === null || undefined}
                onClick={() => void submit({ pictureAction: "clear" }, true)}>
                <span>{t("inspector.notSelected")}</span>{current === null && <Check size={14}/>}
              </button>}
              {matchingSignals.length > 0 && <section className="nle-font-category" aria-label={t("inspector.pictureInput.group.signal")}>
                <h4>{t("inspector.pictureInput.group.signal")}</h4>
                {matchingSignals.map(entry => {
                  const selected = current?.source === "signal" && current.target === entry.id;
                  return <button type="button" key={`signal:${entry.id}`} title={entry.id} disabled={busy}
                    className="nle-picker-choice" aria-current={selected || undefined}
                    onClick={() => void submit({ pictureAction: "set", source: "signal", signal: entry.id }, true)}>
                    <span>{entry.label}</span>{selected && <Check size={14}/>}
                  </button>;
                })}
              </section>}
              {(matchingMedia.length > 0 || missingMediaMatches) && <section className="nle-font-category" aria-label={t("inspector.pictureInput.group.media")}>
                <h4>{t("inspector.pictureInput.group.media")}</h4>
                {missingMediaMatches && current !== null && (
                  <button type="button" key={`media-missing:${current.target}`} title={current.target}
                    className="nle-picker-choice nle-picture-input-missing" aria-current="true" disabled>
                    <span>{currentCatalogEntry?.name ?? current.target.split("/").at(-1) ?? current.target} ({t("inspector.pictureInput.missing")})</span>
                    <Check size={14}/>
                  </button>
                )}
                {matchingMedia.map(entry => {
                  const selected = current?.source === "media" && current.target === entry.id;
                  const mediaDuration = entry.pictureKind === "signal" ? entry.duration : undefined;
                  return <button type="button" key={`media:${entry.id}`} title={entry.id} disabled={busy}
                    className="nle-picker-choice" aria-current={selected || undefined}
                    onClick={() => void submit({
                      pictureAction: "set",
                      source: "media",
                      path: entry.id,
                      ...(mediaDuration === undefined ? {} : { mediaDuration }),
                    }, true)}>
                    <span>{entry.name}</span>{selected && <Check size={14}/>}
                  </button>;
                })}
              </section>}
              {matchingCompositions.length > 0 && <section className="nle-font-category" aria-label={t("inspector.pictureInput.group.composition")}>
                <h4>{t("inspector.pictureInput.group.composition")}</h4>
                {matchingCompositions.map(entry => {
                  const selected = current?.source === "composition" && current.target === entry.id;
                  return <button type="button" key={`comp:${entry.id}`} title={entry.id} disabled={busy}
                    className="nle-picker-choice" aria-current={selected || undefined}
                    onClick={() => void submit({ pictureAction: "set", source: "composition", composition: entry.id }, true)}>
                    <span>{entry.label}</span>{selected && <Check size={14}/>}
                  </button>;
                })}
              </section>}
              {!hasAnyMatches && <p className="dropdown-empty">{t("inspector.pictureInput.empty")}</p>}
            </div>
            {current !== null && <div className="nle-picker-footer nle-picture-input-footer">
              <button type="button" className="nle-picker-action" disabled={busy} onClick={() => show("adjust")}>
                {hasCustomFitOrCrop ? t("inspector.pictureInput.fitCropActive") : t("inspector.pictureInput.fitCrop")}
                <ChevronRight size={14}/>
              </button>
            </div>}
          </> : current !== null && <>
            <button type="button" className="nle-picker-action" onClick={() => show("choose")}>
              <ArrowLeft size={14}/>{t("inspector.pictureInput.back")}
            </button>
            <div className="nle-picture-input-adjust">
              <Row label={t("inspector.pictureInput.fit")}>
                <InspectorButtonGroup label={t("inspector.pictureInput.fit")} disabled={busy}
                  buttons={fitValues.map(fit => ({
                    id: fit,
                    label: t(`inspector.pictureInput.fit.${fit}`),
                    pressed: currentFit === fit,
                    onPress: () => { if (currentFit !== fit) void submit({ pictureAction: "update", fit }); },
                  }))}/>
              </Row>
              <Row label={t("inspector.cropHorizontal")}>
                <div className="nle-field-pair" role="group" aria-label={t("inspector.cropHorizontal")}>
                  <NumberField label={t("inspector.cropLeft.short")} prefix={t("inspector.cropLeft.short")} unit="%"
                    value={cropLeftPct} min={0} max={Math.max(0, Number((99.9 - cropRightPct).toFixed(1)))} step={0.5}
                    disabled={busy} onCommit={value => void submit({ pictureAction: "update", cropLeft: value / 100 })}/>
                  <NumberField label={t("inspector.cropRight.short")} prefix={t("inspector.cropRight.short")} unit="%"
                    value={cropRightPct} min={0} max={Math.max(0, Number((99.9 - cropLeftPct).toFixed(1)))} step={0.5}
                    disabled={busy} onCommit={value => void submit({ pictureAction: "update", cropRight: value / 100 })}/>
                </div>
              </Row>
              <Row label={t("inspector.cropVertical")}>
                <div className="nle-field-pair" role="group" aria-label={t("inspector.cropVertical")}>
                  <NumberField label={t("inspector.cropTop.short")} prefix={t("inspector.cropTop.short")} unit="%"
                    value={cropTopPct} min={0} max={Math.max(0, Number((99.9 - cropBottomPct).toFixed(1)))} step={0.5}
                    disabled={busy} onCommit={value => void submit({ pictureAction: "update", cropTop: value / 100 })}/>
                  <NumberField label={t("inspector.cropBottom.short")} prefix={t("inspector.cropBottom.short")} unit="%"
                    value={cropBottomPct} min={0} max={Math.max(0, Number((99.9 - cropTopPct).toFixed(1)))} step={0.5}
                    disabled={busy} onCommit={value => void submit({ pictureAction: "update", cropBottom: value / 100 })}/>
                </div>
              </Row>
            </div>
            <div className="nle-picker-footer nle-picture-input-footer">
              <button type="button" className="nle-picker-action" disabled={busy || !hasCustomFitOrCrop}
                onClick={() => void submit({ pictureAction: "update", fit: null, cropLeft: 0, cropTop: 0, cropRight: 0, cropBottom: 0 })}>
                {t("inspector.pictureInput.resetFitCrop")}
              </button>
            </div>
          </>}
          {failure !== undefined && <p className="dropdown-empty" role="alert">{failure}</p>}
        </Popover.Popup>
      </Popover.Positioner>
    </Popover.Portal>
  </Popover.Root>;
}
