import { isValidPackId, type PackAccess, type PackProblem } from "@hypit/application/projection";
import { resolveLocalizedText } from "@hypit/project";
import { useReducedMotion } from "motion/react";
import { useEffect, useRef, useState, type FormEvent } from "react";
import type { RegisteredProject } from "../api.js";
import { useI18n } from "../shared/i18n.js";
import { expandMotion } from "../shared/motion.js";
import { StudioDialog } from "../shared/StudioDialog.js";
import {
  buildPack,
  checkoutPack,
  deleteDraftMedia,
  fetchMe,
  fetchMyPacks,
  fetchMySubmissions,
  fetchPackDraft,
  fetchProjectPackContents,
  fetchSubmission,
  fetchTags,
  renderPackShowcase,
  savePackDraft,
  setHandle,
  submitPack,
  useJobProgress,
  type CommunityMe,
  type CommunitySubmission,
  type CommunityTag,
  type MyPack,
  type PackContentsProjection,
  type PackDraft,
} from "./api.js";
import { missingFields, problemField, withTextOf } from "./draft.js";
import { isUsername } from "./EditProfileDialog.js";
import { errorCode, errorText } from "./errors.js";
import { DialogHeader, Field, FieldErrors, FooterProgress, Loading, PrefixInput, Reveal, SelectField, Swap } from "./fields.js";
import { useCommunityT } from "./i18n.js";
import { ContentPicker, PackDetailsForm } from "./PackDetailsForm.js";

/** Another Pack ID solves these. The directory of a Pack is named after its ID. */
const packIdErrors: ReadonlySet<string> = new Set(["pack_id_forbidden", "invalid-pack-id", "pack-directory-occupied"]);

/** Source of an update that changes only the details and keeps what was published. */
const publishedSource = "published";
const sourcesKey = "hypit:pack-sources:v1";

type PackSource = {
  /** Its submission directory. */
  readonly directory: string;
  readonly project?: string;
  readonly only?: readonly string[];
  /** Version in the directory when it was downloaded instead of made from a project. */
  readonly version?: number;
};

/** What each Pack was made from last time, so that an update starts with the same choice and details. */
function readSources(): Readonly<Record<string, PackSource>> {
  try {
    return JSON.parse(localStorage.getItem(sourcesKey) ?? "{}") as Record<string, PackSource>;
  } catch {
    return {};
  }
}

function rememberSource(packId: string, source: PackSource): void {
  try {
    localStorage.setItem(sourcesKey, JSON.stringify({ ...readSources(), [packId]: source }));
  } catch {
    // Without storage the choice is made again next time.
  }
}

/** Projects made from the same Pack share a name, so their folder tells them apart. */
function projectOptions(projects: readonly RegisteredProject[]): readonly { readonly value: string; readonly label: string }[] {
  const folder = (project: RegisteredProject) => project.root.split(/[\\/]/u).filter(part => part !== "").at(-1) ?? project.root;
  return projects.map(project => {
    const namesakes = projects.filter(other => other.id !== project.id && other.name === project.name);
    if (namesakes.length === 0) return { value: project.id, label: project.name };
    const place = namesakes.some(other => folder(other) === folder(project)) ? project.root : folder(project);
    return { value: project.id, label: `${project.name} (${place})` };
  });
}

/** Whether a project makes a Pack as a whole. A canvas alone does not, only with files that it uses. */
const isShareable = ({ hasTimeline, assets }: PackContentsProjection) => hasTimeline || assets.some(asset => asset.used);

export type SubmitOutcome = {
  readonly title: string;
  readonly status: "in-review" | "invalid" | "failed";
};

/** What goes on without the window: the upload, then the check on the server. */
export type SubmitWork = "submit" | "check";

/**
 * Turns a project into a submission in two steps: what goes in, then what only the author knows. The Host builds,
 * exports the finished video, checks and uploads. Closing the window keeps the form and lets a running submission finish.
 */
export function SubmitPackDialog({ open, packId, projects, onClose, onChanged, onWork, onFinished }: {
  readonly open: boolean;
  /** Pack to update or hand in again. A new Pack gets its ID here. */
  readonly packId?: string;
  readonly projects: readonly RegisteredProject[];
  readonly onClose: () => void;
  /** The username or the submissions of the account changed. */
  readonly onChanged: () => void;
  readonly onWork: (work: SubmitWork | undefined) => void;
  /** The Pack is in review, or something stopped it while the window was closed. */
  readonly onFinished: (outcome: SubmitOutcome) => void;
}) {
  const t = useCommunityT();
  const { t: base, locale } = useI18n();
  const reduced = useReducedMotion();

  const [me, setMe] = useState<CommunityMe>();
  const [published, setPublished] = useState<ReadonlyMap<string, MyPack>>(new Map());
  const [submissions, setSubmissions] = useState<readonly CommunitySubmission[]>([]);
  const [tags, setTags] = useState<readonly CommunityTag[]>([]);

  const remembered = packId === undefined ? undefined : readSources()[packId];
  const known = projects.some(project => project.id === remembered?.project && project.exists) ? remembered : undefined;
  const [username, setUsername] = useState("");
  const [shortId, setShortId] = useState(packId?.slice(packId.indexOf(".") + 1) ?? "");
  const [source, setSource] = useState(known?.project ?? "");
  /** Undefined packs the whole project. */
  const [only, setOnly] = useState<ReadonlySet<string> | undefined>(known?.only === undefined ? undefined : new Set(known.only));
  const [contents, setContents] = useState<PackContentsProjection>();

  const [draft, setDraft] = useState<PackDraft>();
  const [warnings, setWarnings] = useState<readonly string[]>([]);
  const draftRef = useRef(draft);
  /** The draft as it is in the submission directory. */
  const savedDraft = useRef(draft);
  /** Source of the draft. */
  const madeFrom = useRef<string>(undefined);
  const [chosenAccess, setChosenAccess] = useState<PackAccess>();
  const [step, setStep] = useState<"content" | "details">("content");
  const [work, setWork] = useState<"build" | SubmitWork>();
  const [error, setError] = useState<string>();
  const [errors, setErrors] = useState<ReadonlyMap<string, readonly string[]>>(new Map());

  const [uploading, setUploading] = useState(false);
  /** The finished video is being made. The form can be filled in meanwhile. */
  const [exporting, setExporting] = useState(false);
  const exportRun = useRef<AbortController>(undefined);

  const cancellation = useRef<AbortController>(undefined);
  const alive = useRef(true);
  const openRef = useRef(open);
  openRef.current = open;
  const body = useRef<HTMLDivElement>(null);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      exportRun.current?.abort();
    };
  }, []);

  // Runs again when the window is opened after a failure.
  useEffect(() => {
    if (!open || me !== undefined) return;
    setError(undefined);
    void Promise.all([fetchMe(), fetchMyPacks(), fetchMySubmissions()]).then(([account, packs, earlier]) => {
      if (!alive.current) return;
      if (!account.canSubmit) {
        setError(t(account.blocked ? "error.blocked" : "error.submissionsClosed"));
        return;
      }
      const owned = new Map(packs.filter(pack => pack.owned).map(pack => [pack.id, pack]));
      setMe(account);
      setPublished(owned);
      setSubmissions(earlier);
      if (packId !== undefined && owned.has(packId)) setSource(current => current || publishedSource);
    }, (failure: unknown) => { if (alive.current) setError(errorText(failure, t)); });
    void fetchTags().then(next => { if (alive.current) setTags(next); }, () => undefined);
  }, [open]);

  useEffect(() => { onWork(work === "build" ? undefined : work); }, [work]);

  // Runs again when the window is opened, because the project can have changed in the meantime.
  useEffect(() => {
    if (!open) return;
    setContents(undefined);
    if (source === "" || source === publishedSource) return;
    let active = true;
    void fetchProjectPackContents(source).then(next => {
      if (!active) return;
      setContents(next);
      // A remembered item may have been renamed or deleted since.
      const present = new Set([...next.components.map(entry => entry.component), ...next.assets.map(asset => asset.path)]);
      setOnly(current => (current === undefined
        ? isShareable(next) ? undefined : new Set()
        : new Set([...current].filter(name => present.has(name)))));
    }, (failure: unknown) => { if (active) setError(errorText(failure, t)); });
    return () => { active = false; };
  }, [source, open]);

  const fullId = `${me?.handle ?? username.trim()}.${shortId.trim()}`;
  // Once a Pack is published, only an administrator changes who may download it.
  const choosesAccess = me?.canPublishRestricted === true && !published.has(fullId);
  const access = published.get(fullId)?.access ?? chosenAccess ?? submissions.find(entry => entry.packId === fullId)?.access ?? "free";
  const progress = useJobProgress(work === "build" ? `pack.build:${fullId}` : work === "submit" ? `pack.submit:${fullId}`
    : exporting ? `pack.showcase:${fullId}` : undefined);

  const changeDraft = (change: (current: PackDraft) => PackDraft, field?: string) => {
    const before = draftRef.current;
    if (before === undefined) return;
    const after = change(before);
    draftRef.current = after;
    setDraft(after);
    if (field !== undefined) {
      // An upload ends long after it was started, so other errors may have been solved by then.
      setErrors(current => (current.has(field) ? new Map([...current].filter(([name]) => name !== field)) : current));
    }
    const replaced = before.listing.cover?.poster;
    if (replaced !== undefined && replaced !== after.listing.cover?.poster) void deleteDraftMedia(after.directory, replaced).catch(() => undefined);
  };

  const showErrors = (next: ReadonlyMap<string, readonly string[]>) => {
    setErrors(next);
    // A message has no height to scroll to until it has unfolded.
    window.setTimeout(() => {
      const target = next.has("") ? body.current?.firstElementChild : body.current?.querySelector("[data-invalid]");
      target?.scrollIntoView({ block: "center", behavior: reduced ? "instant" : "smooth" });
    }, expandMotion(reduced).transition.duration * 1000 + 20);
  };

  const showProblems = (problems: readonly PackProblem[], hasTimeline: boolean) => {
    const next = new Map<string, string[]>();
    for (const problem of problems) {
      const field = problemField(problem, hasTimeline) ?? "";
      const place = [problem.file, problem.path].filter(part => part !== "").join(" ");
      const message = field !== "" || place === "" ? problem.message : `${place}: ${problem.message}`;
      next.set(field, [...(next.get(field) ?? []), message]);
    }
    showErrors(next);
  };

  const saveDraft = async () => {
    const current = draftRef.current;
    if (current === undefined || current === savedDraft.current) return;
    await savePackDraft(current);
    savedDraft.current = current;
  };

  // Uploaded files are in the directory at once. The texts follow soon, so that leaving the page loses neither.
  useEffect(() => {
    if (step !== "details" || work !== undefined) return;
    const timer = window.setTimeout(() => void saveDraft().catch(() => undefined), 800);
    return () => window.clearTimeout(timer);
  }, [draft, step, work]);

  const close = () => {
    onClose();
    if (step === "details" && work === undefined) void saveDraft().catch(() => undefined);
  };

  /** Brings the submission directory up to date with the chosen source. What was filled in before stays. */
  const makeDraft = async (signal: AbortSignal): Promise<{ readonly draft: PackDraft; readonly warnings?: readonly string[] }> => {
    const previous = draftRef.current;
    // When the directory is gone, a new one is made below.
    await saveDraft().catch(() => undefined);
    const sameSource = madeFrom.current === source;
    const last = readSources()[fullId];
    const lastDraft = async () => (last === undefined ? undefined : await fetchPackDraft(last.directory).catch(() => undefined));
    const release = published.get(fullId);

    if (source === publishedSource && release !== undefined) {
      if (sameSource && previous !== undefined) return { draft: previous };
      const draft = (last?.version === release.version ? await lastDraft() : undefined) ?? await checkoutPack(fullId, signal);
      rememberSource(fullId, { directory: draft.directory, version: release.version });
      return { draft };
    }

    const items = only === undefined ? {} : { only: [...only] };
    let directory = (await lastDraft())?.directory;
    if (directory === undefined && release !== undefined) {
      // An update starts with the published details when this computer has none of its own.
      directory = (await checkoutPack(fullId, signal)).directory;
      rememberSource(fullId, { directory, project: source, ...items });
    }
    const built = await buildPack({
      projectId: source, id: shortId.trim(), ...(directory === undefined ? {} : { directory }), ...items,
    }, signal);
    rememberSource(built.packId, { directory: built.directory, project: source, ...items });
    if (!built.created || !sameSource || previous === undefined) return { draft: built, warnings: built.warnings };
    // Another Pack ID means another directory, which starts with the text that is already written.
    const draft = withTextOf(built, previous);
    await savePackDraft(draft);
    return { draft, warnings: built.warnings };
  };

  /** Makes the finished video of the draft and its cover. */
  const exportVideo = async (projectId: string, directory: string) => {
    exportRun.current?.abort();
    const { signal } = exportRun.current = new AbortController();
    setExporting(true);
    setErrors(current => new Map([...current].filter(([field]) => field !== "video")));
    try {
      const { listing: { cover, videos } } = await renderPackShowcase(projectId, directory, signal);
      const current = draftRef.current;
      if (!alive.current || signal.aborted || current === undefined) return;
      const next = { ...current, listing: { ...current.listing, cover, videos } };
      // What was typed meanwhile is still to be saved.
      if (savedDraft.current === current) savedDraft.current = next;
      draftRef.current = next;
      setDraft(next);
    } catch (failure) {
      if (signal.aborted) return;
      setErrors(current => new Map(current).set("video", [errorText(failure, t)]));
    }
    if (!signal.aborted) setExporting(false);
  };

  const prepare = async (event: FormEvent) => {
    event.preventDefault();
    if (me === undefined || work !== undefined) return;
    setError(undefined);
    const username_ = username.trim();
    const invalid = new Map<string, readonly string[]>();
    if (me.handle === null && !isUsername(username_)) invalid.set("handle", [t("handle.rule")]);
    if (!isValidPackId(`${me.handle ?? "user"}.${shortId.trim()}`)) invalid.set("id", [t("submit.idRule")]);
    setErrors(invalid);
    if (invalid.size > 0) return;
    const { signal } = cancellation.current = new AbortController();
    setWork("build");
    try {
      if (me.handle === null) {
        setMe(await setHandle(username_));
        onChanged();
      }
      const { draft: next, warnings: notes = [] } = await makeDraft(signal);
      if (!alive.current || signal.aborted) return;
      madeFrom.current = source;
      draftRef.current = next;
      savedDraft.current = next;
      setDraft(next);
      setWarnings(notes);
      setErrors(new Map());
      setStep("details");
      if (source !== publishedSource && next.contents.hasTimeline) void exportVideo(source, next.directory);
    } catch (failure) {
      if (signal.aborted) return;
      const code = errorCode(failure);
      const message = errorText(failure, t);
      if (code?.startsWith("handle_") === true) setErrors(new Map([["handle", [message]]]));
      else if (code !== undefined && packIdErrors.has(code)) setErrors(new Map([["id", [message]]]));
      else setError(message);
    } finally {
      setWork(undefined);
    }
  };

  const waitForCheck = async (id: string): Promise<CommunitySubmission | undefined> => {
    for (let attempt = 0; alive.current; attempt += 1) {
      // A lost connection does not end the check, so the next round asks again.
      const submission = await fetchSubmission(id).catch(() => undefined);
      if (submission !== undefined && submission.status !== "uploading" && submission.status !== "checking") return submission;
      await new Promise(resolve => setTimeout(resolve, attempt < 15 ? 2_000 : 5_000));
    }
    return undefined;
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const current = draftRef.current;
    if (current === undefined || work !== undefined || exporting) return;
    setError(undefined);
    const missing = missingFields(current);
    if (missing.length > 0) {
      showErrors(new Map(missing.map(field => [field, [t("submit.required")]])));
      return;
    }
    setErrors(new Map());
    const { signal } = cancellation.current = new AbortController();
    setWork("submit");
    const title = resolveLocalizedText(current.manifest.title ?? fullId, locale);
    const stopped = (status: "invalid" | "failed") => { if (!openRef.current) onFinished({ title, status }); };
    try {
      await saveDraft();
      const { submission, problems } = await submitPack(current.directory, choosesAccess ? access : undefined, signal);
      if (submission === null) {
        showProblems(problems, current.contents.hasTimeline);
        stopped("invalid");
        return;
      }
      onChanged();
      setWork("check");
      const checked = await waitForCheck(submission.id);
      if (checked === undefined) return;
      onChanged();
      switch (checked.status) {
        case "in_review":
        case "approved":
          onFinished({ title, status: "in-review" });
          break;
        case "invalid":
          showProblems(checked.problems, current.contents.hasTimeline);
          stopped("invalid");
          break;
        case "withdrawn":
          setError(t("submit.withdrawn"));
          break;
        default:
          setError(t("submit.failed"));
          stopped("failed");
      }
    } catch (failure) {
      if (signal.aborted) return;
      setError(errorText(failure, t));
      stopped("failed");
    } finally {
      setWork(undefined);
    }
  };

  const errorsOf = (field: string) => errors.get(field) ?? [];
  const busy = work !== undefined;
  /** A Pack with a timeline is shown by its finished video, so nothing is handed in without one. */
  const exportFailed = !exporting && draft !== undefined && draft.contents.hasTimeline && errors.has("video");
  const sources = [
    ...(packId !== undefined && published.has(packId) ? [{ value: publishedSource, label: t("submit.publishedVersion") }] : []),
    ...projectOptions(projects.filter(project => project.exists)),
  ];
  const ready = source !== "" && shortId.trim().length > 0
    && (source === publishedSource || only === undefined || only.size > 0)
    && (me?.handle !== null || username.trim().length > 0);

  return (
    <StudioDialog open={open} title={t("submit.heading")} className="studio-modal is-form is-wide" onOpenChange={next => { if (!next) close(); }}>
      <DialogHeader title={t("submit.heading")} onClose={close}/>
      <Swap state={me !== undefined ? step : error === undefined ? "loading" : "missing"} className="studio-modal-step">
        {me === undefined ? (
          error === undefined ? <Loading/> : <p className="studio-modal-copy">{error}</p>
        ) : step === "content" ? (
          <form onSubmit={event => void prepare(event)}>
            <div ref={body} className="studio-modal-body">
              <Reveal show={me.handle === null}>
                <Field label={t("handle.label")} errors={errorsOf("handle")}>
                  {id => <PrefixInput id={id} prefix="@" value={username} disabled={busy} autoFocus onChange={setUsername}/>}
                </Field>
              </Reveal>
              <Field label={t("submit.project")}>
                <SelectField label={t("submit.project")} value={source} options={sources} placeholder={t("submit.chooseProject")} disabled={busy}
                  onChange={next => {
                    if (next === source) return;
                    setSource(next);
                    setOnly(undefined);
                  }}/>
              </Field>
              <Reveal show={source !== "" && source !== publishedSource}>
                <Field label={t("submit.content")}>
                  <SelectField label={t("submit.content")} value={only === undefined ? "project" : "items"} disabled={busy || contents === undefined}
                    options={[
                      ...(contents === undefined || isShareable(contents)
                        ? [{ value: "project", label: t("submit.wholeProject") }] : []),
                      { value: "items", label: t("submit.selectedItems") },
                    ]}
                    onChange={next => setOnly(next === "project" ? undefined : only ?? new Set())}/>
                </Field>
                <Reveal show={only !== undefined && contents !== undefined}>
                  {contents !== undefined && (
                    <ContentPicker contents={contents} selected={only ?? new Set()} disabled={busy} onChange={setOnly}/>
                  )}
                </Reveal>
              </Reveal>
              <Field label={t("submit.packId")} errors={errorsOf("id")}>
                {id => <PrefixInput id={id} prefix={`${me.handle ?? username.trim()}.`} value={shortId} disabled={busy || packId !== undefined}
                  onChange={setShortId}/>}
              </Field>
            </div>
            <FieldErrors messages={error === undefined ? [] : [error]}/>
            <footer className="studio-modal-footer">
              <FooterProgress label={work === "build" ? t("submit.building") : undefined} value={progress}/>
              <button type="button" className="studio-btn-secondary" onClick={() => {
                cancellation.current?.abort();
                close();
              }}>{base("common.cancel")}</button>
              <button type="submit" className="studio-btn-primary" disabled={busy || !ready}>{t("submit.next")}</button>
            </footer>
          </form>
        ) : draft !== undefined && (
          <form onSubmit={event => void submit(event)}>
            <div ref={body} className="studio-modal-body">
              <div className="studio-modal-problems">
                <FieldErrors messages={errorsOf("")}/>
                <FieldErrors warning messages={warnings}/>
              </div>
              <PackDetailsForm draft={draft} tags={tags} disabled={busy} errorsOf={errorsOf}
                access={access} onAccess={choosesAccess ? setChosenAccess : undefined} onChange={changeDraft} exporting={exporting}
                onRetry={exportFailed ? () => void exportVideo(source, draft.directory) : undefined}
                onUploading={(running, failure) => {
                  setUploading(running);
                  if (failure !== undefined) setErrors(current => new Map(current).set("cover", [failure]));
                }}/>
            </div>
            <FieldErrors messages={error === undefined ? [] : [error]}/>
            <footer className="studio-modal-footer">
              <FooterProgress label={work === "submit" ? t("submit.uploading") : work === "check" ? t("submit.checking")
                : exporting ? t("submit.exporting") : undefined} value={progress}/>
              <button type="button" className="studio-btn-secondary" onClick={() => {
                if (work === "check") {
                  close();
                } else if (busy) {
                  cancellation.current?.abort();
                } else {
                  exportRun.current?.abort();
                  setExporting(false);
                  setError(undefined);
                  setErrors(new Map());
                  setStep("content");
                }
              }}>{work === "check" ? base("common.close") : busy ? base("common.cancel") : t("submit.back")}</button>
              <button type="submit" className="studio-btn-primary" disabled={busy || uploading || exporting || exportFailed}>{t("submit.action")}</button>
            </footer>
          </form>
        )}
      </Swap>
    </StudioDialog>
  );
}
