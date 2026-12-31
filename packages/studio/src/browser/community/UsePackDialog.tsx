import { packJobPrefix, type PackAccess } from "@hypit/application/projection";
import { resolveLocalizedText } from "@hypit/project";
import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  ApplicationApiError,
  downloadPack,
  initializeProject,
  isPackAuthError,
  openExternalUrl,
  packUnlockUrl,
  type WorkspaceMode,
} from "../api.js";
import { useI18n } from "../shared/i18n.js";
import { StudioDialog } from "../shared/StudioDialog.js";
import { fetchCommunityPack, redeemCode, useJobProgress, type CommunityPack } from "./api.js";
import { errorCode, errorText } from "./errors.js";
import { DialogHeader, FieldErrors, FooterProgress, Loading, Reveal, Swap } from "./fields.js";
import { useCommunityT } from "./i18n.js";

export type UsePackRequest = {
  readonly packId: string;
  /** Name of the project. */
  readonly name?: string;
};

/** Shows who made a Pack and whether it brings code or Agent instructions before a project is made from it. */
export function UsePackDialog({ open, request, signedIn, onClose, onSignIn, onDone, onLeft, onFailed }: {
  readonly open: boolean;
  readonly request: UsePackRequest;
  readonly signedIn: boolean;
  readonly onClose: () => void;
  readonly onSignIn: () => void;
  readonly onDone: (project: { readonly id: string; readonly mode: WorkspaceMode }) => void;
  /** The project was made after the window was closed. */
  readonly onLeft: () => void;
  /** Called when a download fails after the window was closed. */
  readonly onFailed: (message: string) => void;
}) {
  const t = useCommunityT();
  const { t: base, locale } = useI18n();
  // A redeemed code decides which Pack it unlocks.
  const [packId, setPackId] = useState(request.packId);
  const [pack, setPack] = useState<CommunityPack>();
  const [loadError, setLoadError] = useState<string>();
  const [error, setError] = useState<string>();
  const [locked, setLocked] = useState<{ readonly access: Exclude<PackAccess, "free">; readonly unlockUrl: string | undefined }>();
  const [code, setCode] = useState("");
  const [work, setWork] = useState<{ kind: "download"; downloadId: string } | { kind: "redeem" }>();
  const openRef = useRef(open);
  openRef.current = open;
  // The text stays while the field for the code closes.
  const shownNeed = useRef<Exclude<PackAccess, "free">>("invite");
  if (locked !== undefined) shownNeed.current = locked.access;
  // A transfer may finish before project initialization fails. Retry in the same directory.
  const pending = useRef<Awaited<ReturnType<typeof downloadPack>>>(undefined);
  const cancellation = useRef<AbortController>(undefined);
  const progress = useJobProgress(work?.kind === "download" ? packJobPrefix.download + work.downloadId : undefined);

  useEffect(() => {
    let active = true;
    setPack(undefined);
    setLoadError(undefined);
    void fetchCommunityPack(packId).then(detail => {
      if (!active) return;
      if (detail === undefined) setLoadError(t("error.notFound"));
      else setPack(detail);
    }, (failure: unknown) => { if (active) setLoadError(errorText(failure, t)); });
    return () => { active = false; };
  }, [packId, signedIn, t]);

  const title = pack === undefined ? packId : resolveLocalizedText(pack.manifest.title, locale) || packId;
  const run = async () => {
    const { signal } = cancellation.current = new AbortController();
    const downloadId = crypto.randomUUID();
    setWork({ kind: "download", downloadId });
    setError(undefined);
    try {
      const downloaded = pending.current?.packId === packId
        ? pending.current : await downloadPack(packId, downloadId, signal);
      pending.current = downloaded;
      // The folder is on this computer now, so it becomes a project even when the window was closed in the meantime.
      const project = await initializeProject(downloaded.directory, request.name ?? title);
      pending.current = undefined;
      if (signal.aborted || !openRef.current) onLeft();
      else onDone({ id: project.id, mode: downloaded.hasTimeline ? "timeline" : downloaded.hasCanvas ? "canvas" : "comments" });
    } catch (failure) {
      if (signal.aborted) return;
      if (failure instanceof ApplicationApiError && failure.code === "entitlement_required") {
        const { access } = failure.details ?? {};
        // No subscription unlocks a Pack that is given out by code.
        setLocked(access === "pro" || access === "ultra" ? { access, unlockUrl: packUnlockUrl(failure) } : { access: "invite", unlockUrl: undefined });
      } else {
        const message = isPackAuthError(failure) ? base("discover.packError.signIn") : errorText(failure, t);
        if (openRef.current) setError(message);
        else onFailed(message);
      }
    } finally {
      setWork(undefined);
    }
  };

  const redeem = async (event: FormEvent) => {
    event.preventDefault();
    if (work !== undefined || code.trim().length === 0) return;
    setWork({ kind: "redeem" });
    setError(undefined);
    let unlocked: string;
    try {
      unlocked = (await redeemCode(code.trim())).packId;
    } catch (failure) {
      setError(errorCode(failure) === "not_found" ? t("error.codeNotFound") : errorText(failure, t));
      setWork(undefined);
      return;
    }
    setCode("");
    setLocked(undefined);
    if (!openRef.current) {
      setWork(undefined);
      return;
    }
    if (unlocked === packId) {
      await run();
    } else {
      pending.current = undefined;
      setPackId(unlocked);
      setWork(undefined);
    }
  };

  const facts = pack === undefined ? [] : [
    [t("use.name"), title],
    [t("use.packId"), packId],
    [t("use.author"), `${pack.author.name} @${pack.author.handle}`],
    [t("use.components"), pack.contents.hasComponents === true ? t("use.included") : t("use.none")],
    [t("use.instructions"),
      pack.contents.hasSkill === true || pack.contents.hasAgentFiles === true ? t("use.included") : t("use.none")],
  ];

  return (
    <StudioDialog open={open} title={t("use.title")} className="studio-modal" onOpenChange={next => { if (!next) onClose(); }}>
      <DialogHeader title={t("use.title")} onClose={onClose}/>
      <Swap state={pack !== undefined ? packId : loadError !== undefined ? "missing" : "loading"}>
        {pack !== undefined ? (
          <dl className="studio-modal-facts">
            {facts.map(([label, value]) => (
              <div key={label} className="studio-modal-fact"><dt>{label}</dt><dd>{value}</dd></div>
            ))}
          </dl>
        ) : loadError !== undefined ? <p className="studio-modal-copy">{loadError}</p> : <Loading/>}
      </Swap>

      <Reveal show={locked !== undefined}>
        <form className="studio-modal-redeem" onSubmit={event => void redeem(event)}>
          <p className="studio-field-error">{t(`use.needs.${shownNeed.current}`)}</p>
          <div className="settings-inline-form">
            <input className="settings-mono-input" value={code} disabled={work !== undefined} spellCheck={false} autoComplete="off"
              aria-label={t("use.code")} placeholder={t("use.code")} onChange={event => setCode(event.target.value)}/>
            <button type="submit" className="studio-btn-secondary" disabled={work !== undefined || code.trim().length === 0}>
              {t("use.redeem")}
            </button>
          </div>
        </form>
      </Reveal>
      <FieldErrors messages={error === undefined ? [] : [error]}/>

      <footer className="studio-modal-footer">
        <FooterProgress label={work?.kind === "download" ? t("use.downloading") : undefined} value={progress}/>
        <button type="button" className="studio-btn-secondary" onClick={() => {
          cancellation.current?.abort();
          onClose();
        }}>{base("common.cancel")}</button>
        <Swap state={!signedIn ? "sign-in" : locked === undefined ? "use" : locked.unlockUrl === undefined ? undefined : "unlock"}>
          {!signedIn ? (
            <button type="button" className="studio-btn-primary" onClick={onSignIn}>{base("discover.packError.signInAction")}</button>
          ) : locked === undefined ? (
            <button type="button" className="studio-btn-primary" disabled={pack === undefined || work !== undefined} onClick={() => void run()}>
              {t("use.action")}
            </button>
          ) : (
            <button type="button" className="studio-btn-primary" disabled={work !== undefined} onClick={() => {
              openExternalUrl(locked.unlockUrl!);
              // Back from there the Pack may be unlocked, which the next attempt finds out.
              setLocked(undefined);
            }}>
              {base("discover.packError.unlockAction")}
            </button>
          )}
        </Swap>
      </footer>
    </StudioDialog>
  );
}
