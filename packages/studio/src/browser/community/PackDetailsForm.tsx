import { maxPackTags, packAccessLevels, packCategories, type PackAccess, type PackCategory } from "@hypit/application/projection";
import { resolveLocalizedText } from "@hypit/project";
import { Film } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useRef, useState } from "react";
import { useI18n } from "../shared/i18n.js";
import { fadeMotion } from "../shared/motion.js";
import { draftFileUrl, uploadDraftMedia, type CommunityTag, type PackContentsProjection, type PackDraft } from "./api.js";
import { imageAspect, textIn, withText } from "./draft.js";
import { Field, MediaInput, MultiSelectField, SelectField } from "./fields.js";
import { useCommunityT } from "./i18n.js";

function toggled<Value>(values: ReadonlySet<Value>, changed: readonly Value[], included: boolean): ReadonlySet<Value> {
  const next = new Set(values);
  for (const value of changed) {
    if (included) next.add(value);
    else next.delete(value);
  }
  return next;
}

/** Chooses single components and assets of a project. The first row of each group selects all of it. */
export function ContentPicker({ contents, selected, disabled, onChange }: {
  readonly contents: PackContentsProjection;
  readonly selected: ReadonlySet<string>;
  readonly disabled: boolean;
  readonly onChange: (selected: ReadonlySet<string>) => void;
}) {
  const t = useCommunityT();
  const { locale } = useI18n();
  const groups = [
    {
      label: t("submit.components"),
      items: contents.components.map(component => ({
        id: component.component,
        name: component.component,
        hint: component.offerings.map(offering => resolveLocalizedText(offering.title, locale)).join(", "),
      })),
    },
    {
      label: t("submit.assets"),
      items: contents.assets.map(asset => ({ id: asset.path, name: asset.path.replace(/^assets\//u, ""), hint: "" })),
    },
  ].filter(group => group.items.length > 0);

  if (groups.length === 0) return <p className="studio-modal-copy">{t("submit.noItems")}</p>;
  return (
    <div className="studio-field">
      <div className="studio-choices">
        {groups.map(({ label, items }) => {
          const ids = items.map(item => item.id);
          const count = ids.filter(id => selected.has(id)).length;
          return [
            <label key={label} className="studio-choice is-group">
              <input type="checkbox" checked={count === ids.length} disabled={disabled}
                ref={input => { if (input !== null) input.indeterminate = count > 0 && count < ids.length; }}
                onChange={event => onChange(toggled(selected, ids, event.target.checked))}/>
              <span className="studio-choice-name">{label}</span>
            </label>,
            ...items.map(({ id, name, hint }) => (
              <label key={id} className="studio-choice">
                <input type="checkbox" checked={selected.has(id)} disabled={disabled}
                  onChange={event => onChange(toggled(selected, [id], event.target.checked))}/>
                <span className="studio-choice-name" title={name}>{name}</span>
                {hint.length > 0 && <span className="studio-choice-hint" title={hint}>{hint}</span>}
              </label>
            )),
          ];
        })}
      </div>
    </div>
  );
}

/** What only the author knows about a Pack. Text is written in the interface language. */
export function PackDetailsForm({ draft, tags, access, exporting, disabled, errorsOf, onAccess, onChange, onRetry, onUploading }: {
  readonly draft: PackDraft;
  readonly tags: readonly CommunityTag[];
  readonly access: PackAccess;
  /** The finished video is being made. */
  readonly exporting: boolean;
  readonly disabled: boolean;
  readonly errorsOf: (field: string) => readonly string[];
  /** Undefined when this account or this Pack cannot choose it. */
  readonly onAccess: ((access: PackAccess) => void) | undefined;
  /** `field` is the one whose errors the change may have solved. */
  readonly onChange: (change: (draft: PackDraft) => PackDraft, field: string) => void;
  /** Exports the video again after it failed. */
  readonly onRetry: (() => void) | undefined;
  readonly onUploading: (uploading: boolean, failure?: string) => void;
}) {
  const t = useCommunityT();
  const { t: base, locale } = useI18n();
  const reduced = useReducedMotion();
  const { directory, manifest, listing, contents } = draft;
  const [uploading, setUploading] = useState(false);
  // A new file has the name of the last one, so its address changes with every draft that brings one.
  const version = useVersion(listing.videos ?? listing.cover);
  const url = (path: string | undefined) => (path === undefined ? undefined : draftFileUrl(directory, path, version));

  const pickCover = async (file: File) => {
    setUploading(true);
    onUploading(true);
    let failure: string | undefined;
    try {
      const [aspect, poster] = await Promise.all([imageAspect(file), uploadDraftMedia(directory, coverName(file), file)]);
      onChange(current => ({
        ...current,
        listing: { ...current.listing, cover: { ...(aspect === undefined ? {} : { aspect }), poster } },
      }), "cover");
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    } finally {
      setUploading(false);
      onUploading(false, failure);
    }
  };

  const textField = (field: "title" | "summary", rows?: number) => {
    const value = manifest[field];
    return (
      <Field label={t(`submit.${field}`)} errors={errorsOf(field)}>
        {id => {
          const props = {
            id,
            value: textIn(value, locale),
            // What people read in this language until something is written here.
            placeholder: value === undefined ? "" : resolveLocalizedText(value, locale),
            disabled,
            onChange: (event: { readonly target: { readonly value: string } }) => {
              const text = event.target.value;
              onChange(current => ({
                ...current,
                manifest: { ...current.manifest, [field]: withText(current.manifest[field], locale, text) },
              }), field);
            },
          };
          return rows === undefined ? <input {...props}/> : <textarea {...props} rows={rows}/>;
        }}
      </Field>
    );
  };

  const video = exporting ? undefined : listing.videos?.[0];
  return (
    <>
      {contents.hasTimeline ? (
        <Field label={t("submit.video")} errors={errorsOf("video")}>
          <div className="project-card-media studio-media-output">
            <AnimatePresence initial={false} mode="wait">
              {video !== undefined ? (
                <motion.video key={url(video.src)} src={url(video.src)} poster={url(video.poster)} controls playsInline preload="metadata" {...fadeMotion(reduced)}/>
              ) : onRetry !== undefined ? (
                <motion.div key="retry" className="project-card-placeholder" {...fadeMotion(reduced)}>
                  <button type="button" className="studio-btn-secondary" onClick={onRetry}>{base("app.retry")}</button>
                </motion.div>
              ) : (
                <motion.div key="empty" className="project-card-placeholder" aria-hidden="true" {...fadeMotion(reduced)}>
                  <Film size={20} strokeWidth={1.6}/>
                </motion.div>
              )}
            </AnimatePresence>
          </div>
        </Field>
      ) : (
        <Field label={t("submit.cover")} errors={errorsOf("cover")}>
          <MediaInput label={t("submit.cover")} source={url(listing.cover?.poster)} busy={uploading} disabled={disabled}
            onPick={file => void pickCover(file)}/>
        </Field>
      )}
      {textField("title")}
      {textField("summary", 3)}
      <Field label={t("submit.category")} errors={errorsOf("category")}>
        <SelectField label={t("submit.category")} value={listing.category ?? ""} placeholder={t("submit.choose")} disabled={disabled}
          options={packCategories.map(category => ({ value: category, label: t(`category.${category}`) }))}
          onChange={next => onChange(current => ({ ...current, listing: { ...current.listing, category: next as PackCategory } }), "category")}/>
      </Field>
      <Field label={t("submit.tags")} errors={errorsOf("tags")}>
        <MultiSelectField label={t("submit.tags")} value={listing.tags ?? []} limit={maxPackTags} disabled={disabled}
          options={tags.map(({ id, names }) => ({
            value: id,
            label: names[locale] ?? names.en ?? id,
            keywords: [id, ...Object.values(names)].join(" "),
          }))}
          placeholder={t("submit.choose")} searchLabel={t("submit.searchTags")} emptyLabel={t("submit.noTags")}
          onChange={next => onChange(current => ({ ...current, listing: { ...current.listing, tags: next } }), "tags")}/>
      </Field>
      {onAccess !== undefined && (
        <Field label={t("submit.access")} errors={errorsOf("access")}>
          <SelectField label={t("submit.access")} value={access} disabled={disabled}
            options={packAccessLevels.map(level => ({ value: level, label: t(`access.${level}`) }))}
            onChange={next => onAccess(next as PackAccess)}/>
        </Field>
      )}
    </>
  );
}

function coverName(file: File): string {
  return `cover${/\.[^.]+$/u.exec(file.name)?.[0].toLowerCase() ?? ""}`;
}

/** Counts how often `value` was replaced. */
function useVersion(value: unknown): number {
  const last = useRef({ value, version: 0 });
  if (last.current.value !== value) last.current = { value, version: last.current.version + 1 };
  return last.current.version;
}
