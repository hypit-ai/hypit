import { randomUUID } from "node:crypto";
import { mkdtemp, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  projectCommentsFile,
  type ProjectDocumentStateObservation,
  type ProjectHost,
  type ProjectHostContext,
  type ProjectOwnerProvider,
} from "../index.js";
import { prepareNodeProjectFile } from "../node/index.js";
import { readFeedbackDocument, readFeedbackEdit, type FeedbackComment, type FeedbackSubject } from "./index.js";

export class FeedbackRevisionConflict extends Error {
  override readonly name = "FeedbackRevisionConflict";
  readonly category = "conflict" as const;
  readonly code = "feedback-conflict";
}

/** The Project's shared writer for one Feedback document. */
class NodeFeedbackService {
  #pending: Promise<unknown> = Promise.resolve();

  constructor(private readonly project: ProjectHostContext, private readonly path: string) {}

  #read() {
    try {
      const file = this.project.files.read(this.path);
      const document = readFeedbackDocument(JSON.parse(new TextDecoder().decode(file.bytes)));
      return { version: file.version, comments: document.comments };
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
      return { version: undefined, comments: [] as readonly FeedbackComment[] };
    }
  }

  observeAll(): readonly FeedbackComment[] {
    return this.#read().comments;
  }

  observe(subject: FeedbackSubject): readonly FeedbackComment[] {
    return this.#read().comments.filter(comment => comment.document === subject.document && comment.composition === subject.composition);
  }

  edit(subject: FeedbackSubject, input: unknown): Promise<readonly FeedbackComment[]> {
    const edit = readFeedbackEdit(input);
    const saved = this.#pending.then(async () => {
      const previous = this.#read();
      const comments = [...previous.comments];
      if (edit.kind === "add") {
        comments.push({
          ...subject,
          id: `c-${randomUUID()}`,
          at: edit.at,
          ...(edit.marks !== undefined && edit.marks.length > 0 ? { marks: edit.marks } : {}),
          text: edit.text,
          resolved: false,
        });
      } else {
        const { before } = edit;
        const index = comments.findIndex(comment => comment.id === before.id);
        if (before.document !== subject.document || before.composition !== subject.composition
          || !isDeepStrictEqual(comments[index], before)) {
          throw new FeedbackRevisionConflict("评论已改变，请刷新后重试。");
        }
        if (edit.kind === "remove") comments.splice(index, 1);
        else {
          const nextMarks = edit.marks === undefined
            ? before.marks
            : (edit.marks.length > 0 ? edit.marks : undefined);
          comments[index] = {
            document: before.document,
            composition: before.composition,
            id: before.id,
            at: before.at,
            ...(nextMarks === undefined ? {} : { marks: nextMarks }),
            text: edit.text,
            resolved: edit.resolved,
          };
        }
      }
      const document = readFeedbackDocument({ format: "hypit.feedback", comments });
      const destination = await prepareNodeProjectFile(this.project.boundary.root, this.path,
        { label: "Feedback", createDirectories: true });
      const stage = await mkdtemp(join(dirname(destination.address), ".feedback-"));
      try {
        const temporary = join(stage, "feedback.json");
        await writeFile(temporary, `${JSON.stringify(document, null, 2)}\n`, { flag: "wx" });
        if (this.#read().version !== previous.version) throw new FeedbackRevisionConflict("评论文件已改变，请刷新后重试。");
        await rename(temporary, destination.address);
      } finally {
        await rm(stage, { recursive: true, force: true });
      }
      const savedAt = new Date().toISOString();
      const updatedVersion = this.#read().version;
      this.project.notifyDocumentSaved?.("hypit.feedback", this.path, {
        ...(updatedVersion === undefined ? {} : { revision: updatedVersion }),
        savedAt,
      });
      return document.comments.filter(comment => comment.document === subject.document && comment.composition === subject.composition);
    });
    this.#pending = saved.catch(() => undefined);
    return saved;
  }

  async observeState(): Promise<ProjectDocumentStateObservation> {
    const info = await stat(join(this.project.boundary.root, this.path)).catch(() => undefined);
    if (info === undefined || !info.isFile()) return { exists: false };
    const { version } = this.#read();
    return {
      exists: true,
      ...(version === undefined ? {} : { revision: version }),
      savedAt: info.mtime.toISOString(),
    };
  }

  async close(): Promise<void> { await this.#pending; }
}

const feedbackProvider: ProjectOwnerProvider<NodeFeedbackService, ProjectHostContext> = {
  owner: "hypit.feedback",
  open: (project, path) => new NodeFeedbackService(project, path),
  observeState: service => service.observeState(),
  close: service => service.close(),
};

export function openNodeFeedback(project: ProjectHost, path = projectCommentsFile) {
  return project.documents.open(feedbackProvider, path);
}
