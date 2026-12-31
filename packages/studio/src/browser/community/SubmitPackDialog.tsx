import { useEffect, useRef, useState } from "react";
import type { PackProblem, PackValidation } from "@hypit/application";
import { StudioDialog } from "../shared/StudioDialog.js";
import { fetchSubmission, submitPack, validatePack } from "./api.js";
import { errorText } from "./errors.js";
import { DialogHeader, Field, FieldErrors, FooterProgress } from "./fields.js";
import { useCommunityT } from "./i18n.js";

export type SubmitWork = "submit" | "check";
export type SubmitOutcome = { title: string; status: "submitted" | "invalid" | "failed" };

function messages(problems: readonly PackProblem[]) {
  return problems.map(problem => [problem.file, problem.path, problem.message].filter(Boolean).join(" · "));
}

/** Studio accepts a prepared source. Only this window owns the selected path. */
export function SubmitPackDialog({ open, packId, onClose, onChanged, onWork, onFinished }: {
  readonly open: boolean;
  readonly packId?: string;
  readonly onClose: () => void;
  readonly onChanged: () => void;
  readonly onWork: (work: SubmitWork | undefined) => void;
  readonly onFinished: (outcome: SubmitOutcome) => void;
}) {
  const t = useCommunityT();
  const [source, setSource] = useState("");
  const [checked, setChecked] = useState<PackValidation>();
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<string[]>([]);
  const active = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => active.current?.abort(), []);
  const run = async () => {
    if (active.current) return;
    const { signal } = active.current = new AbortController();
    setBusy(true);
    setErrors([]);
    try {
      if (!checked?.sha256) {
        const result = await validatePack(source.trim(), signal);
        if (result.problems.length) return setErrors(messages(result.problems));
        if (packId && result.packId !== packId) return setErrors([`${t("submit.packId")} · ${result.packId} ≠ ${packId}`]);
        setChecked(result);
        return;
      }
      onWork("submit");
      const result = await submitPack(source.trim(), checked.sha256, packId, signal);
      let entry = result.submission;
      if (!entry) {
        setChecked(undefined);
        return setErrors(messages(result.problems));
      }
      onChanged();
      onWork("check");
      while (entry.status === "checking" || entry.status === "uploading") {
        await new Promise(resolve => setTimeout(resolve, 3000));
        if (signal.aborted) return;
        entry = await fetchSubmission(entry.id);
      }
      if (signal.aborted) return;
      onChanged();
      const ok = entry.status === "approved" || entry.status === "in_review";
      if (!ok) {
        setChecked(undefined);
        setErrors(entry.problems.length ? messages(entry.problems) : [entry.status]);
      }
      onFinished({ title: entry.packId, status: ok ? "submitted" : entry.status === "invalid" ? "invalid" : "failed" });
    } catch (error) {
      if (!signal.aborted) {
        setChecked(undefined);
        setErrors([errorText(error, t)]);
      }
    } finally {
      active.current = undefined;
      if (!signal.aborted) {
        setBusy(false);
        onWork(undefined);
      }
    }
  };
  const heading = packId ?? t("submit.heading");
  return (
    <StudioDialog open={open} title={heading} className="studio-modal" onOpenChange={next => { if (!next) onClose(); }}>
      <DialogHeader title={heading} onClose={onClose}/>
      <Field label={t("submit.source")}>
        {id => <input id={id} className="settings-mono-input" value={source} disabled={busy} spellCheck={false}
          onChange={event => { setSource(event.target.value); setChecked(undefined); setErrors([]); }}/>}
      </Field>
      {checked && <details>
        <summary>{checked.packId} · {checked.paths.length} · {String(checked.contents?.bytes)} B</summary>
        <div style={{ maxHeight: "34vh", overflow: "auto", overflowWrap: "anywhere" }}>
          {checked.paths.map(path => <div key={path}>{path}</div>)}
        </div>
      </details>}
      <FieldErrors messages={errors}/>
      <footer className="studio-modal-footer">
        <FooterProgress label={busy ? t(checked ? "submit.uploading" : "submit.checking") : undefined}/>
        <button type="button" className="studio-btn-primary" disabled={busy || !source.trim()} onClick={() => void run()}>
          {t(checked ? "submit.action" : "submit.next")}
        </button>
      </footer>
    </StudioDialog>
  );
}
