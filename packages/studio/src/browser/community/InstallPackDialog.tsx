import { resolvePackText, type PackAccess } from "@hypit/project";
import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  ApplicationApiError,
  createProjectFromPack,
  fetchPacks,
  installHostPack,
  isPackAuthError,
  openExternalUrl,
  packUnlockUrl,
  type WorkspaceMode,
} from "../api.js";
import { useI18n } from "../shared/i18n.js";
import { StudioDialog } from "../shared/StudioDialog.js";
import { fetchCommunityPack, fetchPackVersion, redeemCode, useJobProgress, type CommunityPack } from "./api.js";
import { errorCode, errorText } from "./errors.js";
import { DialogHeader, FieldErrors, FooterProgress, Loading, Reveal, Swap } from "./fields.js";
import { useCommunityT } from "./i18n.js";

export type InstallRequest = {
  readonly packId: string;
  readonly version?: number;
  /** Creates a project from the Pack once it is installed. */
  readonly project?: { readonly name?: string };
};

export type InstallOutcome = {
  readonly title: string;
  readonly project?: { readonly id: string; readonly mode: WorkspaceMode };
};

/** Shows who made a Pack and whether it brings code or Agent instructions before anything is installed. */
export function InstallPackDialog({ open, request, signedIn, onClose, onSignIn, onDone, onFailed }: {
  readonly open: boolean;
  readonly request: InstallRequest;
  readonly signedIn: boolean;
  readonly onClose: () => void;
  readonly onSignIn: () => void;
  readonly onDone: (outcome: InstallOutcome) => void;
  /** Called when an installation fails after the window was closed. */
  readonly onFailed: (message: string) => void;
}) {
  const t = useCommunityT();
  const { t: base, locale } = useI18n();
  // A redeemed code decides which Pack it unlocks.
  const [packId, setPackId] = useState(request.packId);
  const [pack, setPack] = useState<CommunityPack>();
  const [installed, setInstalled] = useState<{ readonly version: number | undefined }>();
  const [loadError, setLoadError] = useState<string>();
  const [error, setError] = useState<string>();
  const [locked, setLocked] = useState<{ readonly access: Exclude<PackAccess, "free">; readonly unlockUrl: string | undefined }>();
  const [code, setCode] = useState("");
  const [work, setWork] = useState<"install" | "redeem">();
  const openRef = useRef(open);
  openRef.current = open;
  // The text stays while the field for the code closes.
  const shownNeed = useRef<Exclude<PackAccess, "free">>("invite");
  if (locked !== undefined) shownNeed.current = locked.access;
  const cancellation = useRef<AbortController>(undefined);
  const progress = useJobProgress(work === "install" ? `pack.install:${packId}` : undefined);

  useEffect(() => {
    let active = true;
    setPack(undefined);
    setLoadError(undefined);
    const chosen = request.packId === packId ? request.version : undefined;
    void Promise.all([
      // What an earlier version brings can differ from the current one.
      fetchCommunityPack(packId).then(async detail => {
        if (detail === undefined || chosen === undefined || chosen === detail.version) return detail;
        const version = await fetchPackVersion(packId, chosen);
        if (version === undefined) return undefined;
        const { hasComponents, hasSkill, hasAgentFiles } = version;
        return { ...detail, contents: { ...detail.contents, hasComponents, hasSkill, hasAgentFiles } };
      }),
      fetchPacks().catch(() => []),
    ]).then(([detail, packs]) => {
      if (!active) return;
      const local = packs.find(entry => entry.id === packId && entry.state === "ready");
      setInstalled(local === undefined ? undefined : { version: local.version });
      if (detail === undefined) setLoadError(t("error.notFound"));
      else setPack(detail);
    }, (failure: unknown) => { if (active) setLoadError(errorText(failure, t)); });
    return () => { active = false; };
  }, [packId, signedIn, t]);

  const title = pack === undefined ? packId : resolvePackText(pack.manifest.title, locale) || packId;
  const version = request.packId === packId && request.version !== undefined ? request.version : pack?.version;
  const upToDate = installed !== undefined && (version === undefined || installed.version === version);

  const run = async () => {
    const { signal } = cancellation.current = new AbortController();
    setWork("install");
    setError(undefined);
    try {
      if (!upToDate) {
        await installHostPack({
          packId,
          ...(version === undefined ? {} : { version }),
          ...(installed === undefined ? {} : { force: true }),
        }, signal);
      }
      // Closing the window while the Pack downloads gives up the project, not the Pack.
      if (request.project === undefined || !openRef.current) {
        onDone({ title });
        return;
      }
      const { name } = request.project;
      const created = await createProjectFromPack(packId, name === undefined ? {} : { name });
      // The project is in the list, but whoever has left the window is busy with something else.
      if (signal.aborted || !openRef.current) return;
      onDone({
        title,
        project: {
          id: created.project.id,
          mode: created.hasTimeline ? "timeline" : created.hasCanvas ? "canvas" : "comments",
        },
      });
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
    setWork("redeem");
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
      setPackId(unlocked);
      setWork(undefined);
    }
  };

  const [heading, action] = request.project !== undefined
    ? [t("install.projectTitle"), t("install.createProject")]
    : installed !== undefined && !upToDate
      ? [t("install.updateTitle"), t("install.update")]
      : [t("install.title"), t("install.action")];
  const facts = pack === undefined ? [] : [
    [t("install.name"), title],
    [t("install.packId"), packId],
    [t("install.author"), `${pack.author.name} @${pack.author.handle}`],
    ...(request.version !== undefined && request.packId === packId ? [[t("install.version"), `v${request.version}`]] : []),
    [t("install.components"), pack.contents.hasComponents === true ? t("install.included") : t("install.none")],
    [t("install.instructions"),
      pack.contents.hasSkill === true || pack.contents.hasAgentFiles === true ? t("install.included") : t("install.none")],
  ];

  return (
    <StudioDialog open={open} title={heading} className="studio-modal" onOpenChange={next => { if (!next) onClose(); }}>
      <DialogHeader title={heading} onClose={onClose}/>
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
          <p className="studio-field-error">{t(`install.needs.${shownNeed.current}`)}</p>
          <div className="settings-inline-form">
            <input className="settings-mono-input" value={code} disabled={work !== undefined} spellCheck={false} autoComplete="off"
              aria-label={t("install.code")} placeholder={t("install.code")} onChange={event => setCode(event.target.value)}/>
            <button type="submit" className="studio-btn-secondary" disabled={work !== undefined || code.trim().length === 0}>
              {t("install.redeem")}
            </button>
          </div>
        </form>
      </Reveal>
      <FieldErrors messages={error === undefined ? [] : [error]}/>

      <footer className="studio-modal-footer">
        <FooterProgress label={work === "install" ? t("install.installing") : undefined} value={progress}/>
        <button type="button" className="studio-btn-secondary" onClick={() => {
          cancellation.current?.abort();
          onClose();
        }}>{base("common.cancel")}</button>
        <Swap state={!signedIn ? "sign-in" : locked === undefined ? "install" : locked.unlockUrl === undefined ? undefined : "unlock"}>
          {!signedIn ? (
            <button type="button" className="studio-btn-primary" onClick={onSignIn}>{base("discover.packError.signInAction")}</button>
          ) : locked === undefined ? (
            <button type="button" className="studio-btn-primary" disabled={pack === undefined || work !== undefined} onClick={() => void run()}>
              {action}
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
