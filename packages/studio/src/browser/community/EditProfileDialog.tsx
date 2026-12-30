import { isValidPackId } from "@hypit/application/projection";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { useI18n } from "../shared/i18n.js";
import { StudioDialog } from "../shared/StudioDialog.js";
import { fetchMe, saveProfile, setHandle, uploadAvatar, type CommunityMe } from "./api.js";
import { errorCode, errorText } from "./errors.js";
import { DialogHeader, Field, FieldErrors, FooterProgress, Loading, PrefixInput, Reveal, Swap } from "./fields.js";
import { useCommunityT } from "./i18n.js";

const maxNameLength = 30;
const maxBioLength = 200;
const maxAvatarBytes = 2 * 1024 * 1024;

/** A username is the first half of a Pack ID, so both follow the same rule. */
export function isUsername(value: string): boolean {
  return isValidPackId(`${value}.pack`);
}

/** Edits the picture, name and bio of the Hypit account. An account without a username also chooses one here. */
export function EditProfileDialog({ open, avatarUrl, onClose, onSaved }: {
  readonly open: boolean;
  /** Current picture of the account, or undefined when it has none. */
  readonly avatarUrl: string | undefined;
  readonly onClose: () => void;
  /** `isOpen` is false when the window was closed while the profile was being saved. */
  readonly onSaved: (me: CommunityMe, isOpen: boolean) => void;
}) {
  const t = useCommunityT();
  const { t: base } = useI18n();
  const picker = useRef<HTMLInputElement>(null);
  const openRef = useRef(open);
  openRef.current = open;
  const [me, setMe] = useState<CommunityMe>();
  const [handle, setHandleText] = useState("");
  const [name, setName] = useState("");
  const [bio, setBio] = useState("");
  const [picture, setPicture] = useState<{ readonly file: File; readonly url: string }>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const [handleError, setHandleError] = useState<string>();

  useEffect(() => {
    let active = true;
    void fetchMe().then(next => {
      if (!active) return;
      setMe(next);
      setName(next.name);
      setBio(next.bio);
    }, (failure: unknown) => { if (active) setError(errorText(failure, t)); });
    return () => { active = false; };
  }, []);
  useEffect(() => () => { if (picture !== undefined) URL.revokeObjectURL(picture.url); }, [picture]);

  const pick = (file: File) => {
    if (file.size > maxAvatarBytes) {
      setError(t("profile.pictureTooLarge"));
      return;
    }
    setError(undefined);
    setPicture({ file, url: URL.createObjectURL(file) });
  };

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (me === undefined || saving) return;
    setError(undefined);
    setHandleError(undefined);
    const username = handle.trim();
    if (me.handle === null && !isUsername(username)) {
      setHandleError(t("handle.rule"));
      return;
    }
    setSaving(true);
    try {
      let current = me;
      if (current.handle === null) {
        // The answer has the username where no name was chosen, which is not a name to keep.
        current = { ...await setHandle(username), name: me.name };
        // Kept, so that a retry after a later step fails does not choose the username again.
        setMe(current);
      }
      if (picture !== undefined) await uploadAvatar(picture.file);
      const changes = {
        ...(name.trim() === me.name ? {} : { name: name.trim() }),
        ...(bio.trim() === me.bio ? {} : { bio: bio.trim() }),
      };
      if (Object.keys(changes).length > 0) await saveProfile(changes);
      onSaved(current, openRef.current);
    } catch (failure) {
      const message = errorText(failure, t);
      if (errorCode(failure)?.startsWith("handle_") === true) setHandleError(message);
      else setError(message);
    } finally {
      setSaving(false);
    }
  };

  const shownPicture = picture?.url ?? avatarUrl;
  const initial = (name.match(/[A-Za-z0-9\u4e00-\u9fff]/u)?.[0] ?? "H").toUpperCase();

  return (
    <StudioDialog open={open} title={t("profile.title")} className="studio-modal is-form" onOpenChange={next => { if (!next) onClose(); }}>
      <DialogHeader title={t("profile.title")} onClose={onClose}/>
      <form onSubmit={event => void save(event)}>
        <Swap state={me !== undefined ? "fields" : error === undefined ? "loading" : undefined} className={me === undefined ? "" : "studio-modal-body"}>
          {me === undefined ? <Loading/> : <>
            <div className="studio-modal-avatar">
              <span className="settings-avatar-lg is-connected" aria-hidden="true">
                {shownPicture === undefined
                  ? <span>{initial}</span>
                  : <img key={shownPicture} className="studio-avatar-img" src={shownPicture} alt=""/>}
              </span>
              <input ref={picker} type="file" hidden accept="image/png,image/jpeg,image/gif,image/webp" onChange={event => {
                const file = event.currentTarget.files?.[0];
                event.currentTarget.value = "";
                if (file !== undefined) pick(file);
              }}/>
              <button type="button" className="studio-btn-secondary" disabled={saving} onClick={() => picker.current?.click()}>
                {t("profile.changePicture")}
              </button>
            </div>
            <Reveal show={me.handle === null}>
              <Field label={t("handle.label")} errors={handleError === undefined ? [] : [handleError]}>
                {id => <PrefixInput id={id} prefix="@" value={handle} disabled={saving} autoFocus onChange={setHandleText}/>}
              </Field>
            </Reveal>
            <Field label={t("profile.name")}>
              {id => <input id={id} value={name} maxLength={maxNameLength} disabled={saving} onChange={event => setName(event.target.value)}/>}
            </Field>
            <Field label={t("profile.bio")}>
              {id => <textarea id={id} value={bio} rows={3} maxLength={maxBioLength} disabled={saving} onChange={event => setBio(event.target.value)}/>}
            </Field>
          </>}
        </Swap>
        <FieldErrors messages={error === undefined ? [] : [error]}/>
        <footer className="studio-modal-footer">
          <FooterProgress label={saving ? t("profile.saving") : undefined}/>
          <button type="button" className="studio-btn-secondary" onClick={onClose}>{base("common.cancel")}</button>
          <button type="submit" className="studio-btn-primary"
            disabled={me === undefined || saving || (name.trim().length === 0 && me.name !== "") || (me.handle === null && handle.trim().length === 0)}>
            {base("common.save")}
          </button>
        </footer>
      </form>
    </StudioDialog>
  );
}
