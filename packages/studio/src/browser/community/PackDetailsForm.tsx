import {
  maxPackTags,
  packAccessLevels,
  packCategories,
  type PackAccess,
  type PackCategory,
} from "@hypit/application/projection";
import { resolveLocalizedText } from "@hypit/project";
import { Plus } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useEffect, useRef, useState } from "react";
import { useI18n } from "../shared/i18n.js";
import { expandMotion } from "../shared/motion.js";
import {
  draftFileUrl,
  uploadDraftMedia,
  uploadOfferingCover,
  type CommunityTag,
  type PackContentsProjection,
  type PackDraft,
  type PackListingDraft,
  type PackVideo,
} from "./api.js";
import {
  freeMediaName, imageAspect, offeringField, readVideo, textIn, withCover, withText,
} from "./draft.js";
import { ClearButton, Field, FieldErrors, MediaInput, MultiSelectField, Reveal, SelectField } from "./fields.js";
import { useCommunityT } from "./i18n.js";

const maxVideos = 3;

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

/** Everything people see before they use a Pack. Text is written in the interface language. */
export function PackDetailsForm({ draft, tags, access, disabled, errorsOf, onAccess, onChange, onFieldError, onUploading }: {
  readonly draft: PackDraft;
  readonly tags: readonly CommunityTag[];
  readonly access: PackAccess;
  readonly disabled: boolean;
  readonly errorsOf: (field: string) => readonly string[];
  /** Undefined when this account or this Pack cannot choose it. */
  readonly onAccess: ((access: PackAccess) => void) | undefined;
  /** `field` is the one whose errors the change may have solved. */
  readonly onChange: (change: (draft: PackDraft) => PackDraft, field: string) => void;
  readonly onFieldError: (field: string, message: string) => void;
  readonly onUploading: (uploading: boolean) => void;
}) {
  const t = useCommunityT();
  const { locale } = useI18n();
  const reduced = useReducedMotion();
  const { directory, manifest, listing, contents } = draft;
  const [uploading, setUploading] = useState<ReadonlySet<string>>(new Set());
  // A replaced file may reuse a name, so its address changes with every upload.
  const [version, setVersion] = useState(0);
  const latest = useRef(draft);
  latest.current = draft;

  useEffect(() => { onUploading(uploading.size > 0); }, [uploading, onUploading]);

  const url = (path: string | undefined) => (path === undefined ? undefined : draftFileUrl(directory, path, version));
  const changeListing = (field: string, change: (listing: PackListingDraft) => PackListingDraft) =>
    onChange(current => ({ ...current, listing: change(current.listing) }), field);
  const changeVideo = (id: string, patch: Partial<PackVideo>) => changeListing(`video:${id}${"poster" in patch ? ":poster" : ""}`, current => ({
    ...current,
    videos: (current.videos ?? []).map(video => (video.id === id ? { ...video, ...patch } : video)),
  }));

  /** Saves a file for one place in the form. `slot` marks that place as busy. */
  const store = async (slot: string, field: string, save: () => Promise<string>, apply: (path: string) => void) => {
    setUploading(current => toggled(current, [slot], true));
    try {
      const path = await save();
      setVersion(current => current + 1);
      apply(path);
    } catch (failure) {
      onFieldError(field, failure instanceof Error ? failure.message : String(failure));
    } finally {
      setUploading(current => toggled(current, [slot], false));
    }
  };

  const upload = (slot: string, field: string, stem: string, file: File | Blob, apply: (path: string) => void) =>
    store(slot, field, () => uploadDraftMedia(directory, freeMediaName(stem, file, latest.current.listing), file), apply);

  /** A cover belongs to its Offering inside the Pack. */
  const pickOfferingCover = (component: string, offering: string, kind: "poster" | "motion", file: File) => {
    const field = offeringField(component, offering);
    return store(`${field}:${kind}`, field, () => uploadOfferingCover(directory, component, offering, file),
      path => onChange(current => withCover(current, { component, offering }, { [kind]: path }), field));
  };

  const pickCover = async (file: File) => {
    const aspect = await imageAspect(file);
    await upload("cover", "cover", "cover", file, path => changeListing("cover", current => ({
      ...current,
      cover: { ...current.cover, ...(aspect === undefined ? {} : { aspect }), poster: path },
    })));
  };

  const pickVideo = async (file: File, id?: string) => {
    const taken = new Set((latest.current.listing.videos ?? []).map(video => video.id));
    let target = id ?? "video";
    for (let index = 2; id === undefined && taken.has(target); index += 1) target = `video-${index}`;
    const slot = id ?? "new-video";
    const info = await readVideo(file);
    await upload(slot, id === undefined ? "videos" : `video:${id}`, target, file, src => {
      const shape = info === undefined ? {} : { aspect: info.aspect };
      if (id !== undefined) changeVideo(id, { src, ...shape });
      else {
        changeListing("videos", current => ({ ...current, videos: [...(current.videos ?? []), { id: target, src, ...shape }] }));
      }
    });
    const added = latest.current.listing.videos?.find(video => video.id === target);
    if (info?.frame !== undefined && added?.poster === undefined) await pickPoster(target, info.frame);
  };

  const pickPoster = (id: string, file: File | Blob) =>
    upload(`${id}:poster`, `video:${id}:poster`, `${id}-poster`, file, poster => changeVideo(id, { poster }));

  const textField = (field: "title" | "summary" | "description" | "prompt", rows: number | undefined) => {
    const value = manifest[field];
    const input = (id: string) => {
      const props = {
        id,
        value: textIn(value, locale),
        // What people read in this language until something is written here.
        placeholder: (value === undefined ? "" : resolveLocalizedText(value, locale)),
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
    };
    return <Field label={t(`submit.${field}`)} errors={errorsOf(field)}>{input}</Field>;
  };

  const videos = listing.videos ?? [];
  const offerings = contents.components.flatMap(({ component, offerings: all }) => all.map(offering => ({ component, ...offering })));

  return (
    <>
      {textField("title", undefined)}
      {textField("summary", undefined)}
      {textField("description", 3)}
      <div className="studio-field-row">
        <Field label={t("submit.category")} errors={errorsOf("category")}>
          <SelectField label={t("submit.category")} value={listing.category ?? ""} placeholder={t("submit.choose")} disabled={disabled}
            options={packCategories.map(category => ({ value: category, label: t(`category.${category}`) }))}
            onChange={next => changeListing("category", current => ({ ...current, category: next as PackCategory }))}/>
        </Field>
        <Field label={t("submit.tags")} errors={errorsOf("tags")}>
          <MultiSelectField label={t("submit.tags")} value={listing.tags ?? []} limit={maxPackTags} disabled={disabled}
            options={tags.map(({ id, names }) => ({
              value: id,
              label: names[locale] ?? names.en ?? id,
              keywords: [id, ...Object.values(names)].join(" "),
            }))}
            placeholder={t("submit.choose")} searchLabel={t("submit.searchTags")} emptyLabel={t("submit.noTags")}
            onChange={next => changeListing("tags", current => ({ ...current, tags: next }))}/>
        </Field>
      </div>
      {textField("prompt", 3)}

      <div className="studio-field-row">
        <Field label={t("submit.cover")} errors={errorsOf("cover")}>
          <MediaInput label={t("submit.cover")} kind="image" source={url(listing.cover?.poster)} busy={uploading.has("cover")} disabled={disabled}
            onPick={file => void pickCover(file)}/>
        </Field>
        <Field label={t("submit.coverPreview")} errors={errorsOf("coverPreview")}
          action={(
            <ClearButton label={t("submit.remove")} shown={listing.cover?.preview !== undefined} disabled={disabled}
              onClick={() => changeListing("coverPreview", current => {
                const { preview: _previous, ...cover } = current.cover ?? {};
                return { ...current, cover };
              })}/>
          )}>
          <MediaInput label={t("submit.coverPreview")} kind="video" source={url(listing.cover?.preview)} busy={uploading.has("coverPreview")}
            disabled={disabled} onPick={file => void upload("coverPreview", "coverPreview", "cover-preview", file, preview =>
              changeListing("coverPreview", current => ({ ...current, cover: { ...current.cover, preview } })))}/>
        </Field>
      </div>

      <AnimatePresence initial={false}>
        {videos.map((video, index) => (
          <motion.div key={video.id} className="studio-reveal" {...expandMotion(reduced)}>
            <div className="studio-field-row">
              <Field label={videos.length > 1 ? `${t("submit.video")} ${index + 1}` : t("submit.video")} errors={errorsOf(`video:${video.id}`)}
                action={(
                  <ClearButton label={t("submit.remove")} disabled={disabled} onClick={() => changeListing(`video:${video.id}`, current => ({
                    ...current,
                    videos: (current.videos ?? []).filter(entry => entry.id !== video.id),
                  }))}/>
                )}>
                <MediaInput label={t("submit.video")} kind="video" source={url(video.src)} busy={uploading.has(video.id)} disabled={disabled}
                  onPick={file => void pickVideo(file, video.id)}/>
              </Field>
              <Field label={t("submit.poster")} errors={errorsOf(`video:${video.id}:poster`)}>
                <MediaInput label={t("submit.poster")} kind="image" source={url(video.poster)} busy={uploading.has(`${video.id}:poster`)}
                  disabled={disabled} onPick={file => void pickPoster(video.id, file)}/>
              </Field>
            </div>
          </motion.div>
        ))}
      </AnimatePresence>
      <Reveal show={videos.length === 0}>
        <div className="studio-field-row">
          <Field label={t("submit.video")} errors={errorsOf("videos")}>
            <MediaInput label={t("submit.video")} kind="video" source={undefined} busy={uploading.has("new-video")} disabled={disabled}
              onPick={file => void pickVideo(file)}/>
          </Field>
        </div>
      </Reveal>
      <Reveal show={videos.length > 0 && videos.length < maxVideos}>
        <AddVideoButton busy={uploading.has("new-video")} disabled={disabled} onPick={file => void pickVideo(file)}/>
      </Reveal>
      <FieldErrors messages={videos.length > 0 ? errorsOf("videos") : []}/>

      <Reveal show={offerings.length > 0}>
        <Field label={t("submit.components")} errors={[]}>
          {offerings.length > 0 && <div className="studio-choices is-editable">
            {offerings.map(({ component, offering, title, poster, motion: clip }) => {
              const field = offeringField(component, offering);
              return (
                <OfferingRow key={field} title={resolveLocalizedText(title, locale) || offering} component={component} poster={url(poster)} motion={url(clip)}
                  busy={kind => uploading.has(`${field}:${kind}`)} disabled={disabled} errors={errorsOf(field)}
                  onPick={(kind, file) => void pickOfferingCover(component, offering, kind, file)}/>
              );
            })}
          </div>}
        </Field>
      </Reveal>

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

function AddVideoButton({ busy, disabled, onPick }: {
  readonly busy: boolean;
  readonly disabled: boolean;
  readonly onPick: (file: File) => void;
}) {
  const t = useCommunityT();
  const input = useRef<HTMLInputElement>(null);
  return (
    <div className="studio-field">
      <input ref={input} type="file" hidden accept="video/mp4,video/webm" onChange={event => {
        const file = event.currentTarget.files?.[0];
        event.currentTarget.value = "";
        if (file !== undefined) onPick(file);
      }}/>
      <button type="button" className="studio-btn-secondary" disabled={disabled || busy} onClick={() => input.current?.click()}>
        <Plus size={14} strokeWidth={1.9} aria-hidden="true"/><span>{t("submit.addVideo")}</span>
      </button>
    </div>
  );
}

/** An Offering with its covers inside the Pack. Its title comes from the component. */
function OfferingRow({ title, component, poster, motion: clip, busy, disabled, errors, onPick }: {
  readonly title: string;
  readonly component: string;
  readonly poster: string | undefined;
  readonly motion: string | undefined;
  readonly busy: (kind: "poster" | "motion") => boolean;
  readonly disabled: boolean;
  readonly errors: readonly string[];
  readonly onPick: (kind: "poster" | "motion", file: File) => void;
}) {
  const t = useCommunityT();
  return (
    <div>
      <div className="studio-choice" data-invalid={errors.length > 0 || undefined}>
        <span className="studio-choice-name" title={title}>{title}</span>
        <span className="studio-choice-hint" title={component}>{component}</span>
        <MediaInput small label={t("submit.cardPoster")} kind="image" source={poster} busy={busy("poster")} disabled={disabled}
          onPick={file => onPick("poster", file)}/>
        <MediaInput small label={t("submit.cardMotion")} kind="video" source={clip} busy={busy("motion")} disabled={disabled}
          onPick={file => onPick("motion", file)}/>
      </div>
      <FieldErrors messages={errors}/>
    </div>
  );
}
