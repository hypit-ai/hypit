import type { FeedbackComment, FeedbackEdit, FeedbackSubject } from "@hypit/project/comments";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { subscribeApplicationEvents } from "../api.js";

export type ProjectCommentsFilter = {
  readonly document?: string;
  readonly composition?: string;
  readonly status?: "open" | "resolved" | "all";
};

export type ProjectCommentsClient = {
  readonly projectId: string;
  list(filter?: ProjectCommentsFilter, signal?: AbortSignal): Promise<readonly FeedbackComment[]>;
  edit(subject: FeedbackSubject, edit: FeedbackEdit): Promise<readonly FeedbackComment[]>;
  subscribe(onChange: () => void): () => void;
};

export type ProjectCommentsState = {
  readonly comments: readonly FeedbackComment[];
  readonly loaded: boolean;
  readonly failure: string;
  readonly busy: boolean;
  readonly refresh: () => Promise<void>;
  readonly edit: (operation: FeedbackEdit) => Promise<readonly FeedbackComment[] | undefined>;
};

const emptyComments: readonly FeedbackComment[] = [];
const feedbackEventKinds: ReadonlySet<string> = new Set(["project.document.changed"]);

async function parseCommentsResponse(response: Response): Promise<readonly FeedbackComment[]> {
  const payload = await response.json().catch(() => undefined) as
    | { readonly comments?: readonly FeedbackComment[]; readonly error?: string; readonly message?: string }
    | undefined;
  if (!response.ok) {
    throw new Error(payload?.error ?? payload?.message ?? `Comments request failed (${response.status}).`);
  }
  if (!Array.isArray(payload?.comments)) {
    throw new Error("Comments response was malformed.");
  }
  return payload.comments;
}

/**
 * Standalone project-scoped client for the Feedback owner (`GET/POST /api/projects/:id/comments`)
 * with live change notifications over ApplicationHost WS (`project.document.changed`).
 */
export function createProjectCommentsClient(projectId: string): ProjectCommentsClient {
  const basePath = `/api/projects/${encodeURIComponent(projectId)}/comments`;

  return {
    projectId,
    async list(filter?: ProjectCommentsFilter, signal?: AbortSignal): Promise<readonly FeedbackComment[]> {
      const params = new URLSearchParams();
      if (filter?.document !== undefined && filter.document.length > 0) params.set("document", filter.document);
      if (filter?.composition !== undefined && filter.composition.length > 0) params.set("composition", filter.composition);
      params.set("status", filter?.status ?? "all");
      const query = params.toString();
      const response = await fetch(query.length > 0 ? `${basePath}?${query}` : basePath, {
        cache: "no-store",
        ...(signal === undefined ? {} : { signal }),
      });
      return await parseCommentsResponse(response);
    },
    async edit(subject: FeedbackSubject, edit: FeedbackEdit): Promise<readonly FeedbackComment[]> {
      const response = await fetch(basePath, {
        method: "POST",
        cache: "no-store",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          document: subject.document,
          composition: subject.composition,
          edit,
        }),
      });
      return await parseCommentsResponse(response);
    },
    subscribe(onChange: () => void): () => void {
      return subscribeApplicationEvents(onChange, {
        kinds: feedbackEventKinds,
        projectId,
        owner: "hypit.feedback",
      });
    },
  };
}

/**
 * Subscribe to and mutate project comments for one `(projectId, document, composition)` subject.
 * Independent of NLE Product Sessions: live updates arrive directly from ApplicationHost WS.
 */
export function useProjectComments(
  projectId: string | undefined,
  subject: FeedbackSubject | undefined,
): ProjectCommentsState {
  const client = useMemo(
    () => (projectId === undefined ? undefined : createProjectCommentsClient(projectId)),
    [projectId],
  );
  const document = subject?.document;
  const composition = subject?.composition;
  const scopeKey = projectId !== undefined && document !== undefined && composition !== undefined
    ? JSON.stringify([projectId, document, composition])
    : undefined;

  const [result, setResult] = useState<{ readonly key: string; readonly comments: readonly FeedbackComment[] }>();
  const [failure, setFailure] = useState("");
  const [busy, setBusy] = useState(false);

  const sequence = useRef(0);
  const pendingWrites = useRef(0);
  const deferredRefresh = useRef(false);
  const writeQueue = useRef<Promise<void>>(Promise.resolve());
  const activeScope = useRef<string | undefined>(undefined);
  const activeAbort = useRef<AbortController | undefined>(undefined);
  activeScope.current = scopeKey;

  const refresh = useCallback(async () => {
    if (client === undefined || scopeKey === undefined || document === undefined || composition === undefined) return;
    if (pendingWrites.current > 0) {
      deferredRefresh.current = true;
      return;
    }
    activeAbort.current?.abort();
    const controller = new AbortController();
    activeAbort.current = controller;
    const key = ++sequence.current;
    try {
      const comments = await client.list({ document, composition, status: "all" }, controller.signal);
      if (key === sequence.current && activeScope.current === scopeKey) {
        setResult({ key: scopeKey, comments });
        setFailure("");
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      if (key === sequence.current && activeScope.current === scopeKey) {
        setFailure(error instanceof Error ? error.message : String(error));
      }
    }
  }, [client, scopeKey, document, composition]);

  const latestRefresh = useRef(refresh);
  useEffect(() => {
    latestRefresh.current = refresh;
  }, [refresh]);

  useEffect(() => {
    setFailure("");
    if (client === undefined || scopeKey === undefined) return;
    void refresh();
    const onFocus = () => { void latestRefresh.current(); };
    window.addEventListener("focus", onFocus);
    const unsubscribe = client.subscribe(() => { void latestRefresh.current(); });
    return () => {
      sequence.current += 1;
      activeAbort.current?.abort();
      window.removeEventListener("focus", onFocus);
      unsubscribe();
    };
  }, [client, scopeKey, refresh]);

  const edit = useCallback((operation: FeedbackEdit): Promise<readonly FeedbackComment[] | undefined> => {
    if (client === undefined || scopeKey === undefined || document === undefined || composition === undefined) {
      return Promise.resolve(undefined);
    }
    const targetClient = client;
    const targetScope = scopeKey;
    const targetSubject: FeedbackSubject = { document, composition };
    pendingWrites.current += 1;
    setBusy(true);

    let settle!: (comments: readonly FeedbackComment[] | undefined) => void;
    const outcome = new Promise<readonly FeedbackComment[] | undefined>((resolve) => { settle = resolve; });

    writeQueue.current = writeQueue.current.then(async () => {
      activeAbort.current?.abort();
      const key = ++sequence.current;
      if (activeScope.current === targetScope) setFailure("");
      try {
        const comments = await targetClient.edit(targetSubject, operation);
        if (activeScope.current === targetScope && key === sequence.current) {
          setResult({ key: targetScope, comments });
        }
        settle(comments);
      } catch (error) {
        if (activeScope.current === targetScope && key === sequence.current) {
          setFailure(error instanceof Error ? error.message : String(error));
        }
        settle(undefined);
      } finally {
        pendingWrites.current -= 1;
        if (pendingWrites.current === 0) {
          setBusy(false);
          if (deferredRefresh.current) {
            deferredRefresh.current = false;
            void latestRefresh.current();
          }
        }
      }
    });

    return outcome;
  }, [client, scopeKey, document, composition]);

  return {
    comments: result !== undefined && result.key === scopeKey ? result.comments : emptyComments,
    loaded: scopeKey !== undefined && result !== undefined && result.key === scopeKey,
    failure,
    busy,
    refresh,
    edit,
  };
}
