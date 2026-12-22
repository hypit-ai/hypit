import { useEffect, useState } from "react";
import { flushSync } from "react-dom";

export type InspectorGestureView = {
  readonly disabled: boolean;
  readonly revision: string;
  readonly currentRevision: string;
  readonly revisionOrder: (revision: string) => number;
  readonly editVersion: number;
};

/** Keep released edits visible until their accepted revision reaches this Inspector projection. */
export function useInspectorGestureSubmissions<Edit>(
  { disabled, revision, currentRevision, revisionOrder, editVersion }: InspectorGestureView,
  send: (edit: Edit) => Promise<string | undefined>,
) {
  type Submission = { readonly edit: Edit; readonly editVersion: number; readonly revision?: string };
  const [submissions, setSubmissions] = useState<readonly Submission[]>([]);
  const projectedOrder = revisionOrder(revision);
  const awaitingProjection = (entry: Submission) =>
    entry.editVersion === editVersion
    && (entry.revision === undefined || (entry.revision !== revision && revisionOrder(entry.revision) > projectedOrder));
  useEffect(() => {
    setSubmissions(current => {
      const relevant = current.filter(entry =>
        entry.editVersion === editVersion
        && (entry.revision === undefined || (entry.revision !== revision && revisionOrder(entry.revision) > projectedOrder)));
      return relevant.length === current.length ? current : relevant;
    });
  }, [editVersion, projectedOrder, revision, revisionOrder, submissions]);
  const pending = submissions.filter(awaitingProjection);
  const submit = (edit: Edit) => {
    const entry: Submission = { edit, editVersion };
    flushSync(() => setSubmissions(current => [...current, entry]));
    const settle = (accepted: string | undefined) => setSubmissions(current => current.flatMap(candidate =>
      candidate !== entry ? [candidate] : accepted === undefined ? [] : [{ ...entry, revision: accepted }]));
    void send(edit).then(settle, () => settle(undefined));
  };
  return { pending: pending.map(entry => entry.edit), editable: !disabled && (revision === currentRevision || pending.length > 0), submit };
}
