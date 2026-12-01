# @hypit/feedback

The Feedback owner format and service. The Node entry point `@hypit/feedback/node` leases a document from
the ProjectHost with `openNodeFeedback(project)`. It defaults to `feedback/project.feedback.json`.

The file has format `hypit.feedback` and a `comments` array. Each comment records `id`, the project-relative
SVML `document`, `composition`, exact `at` using the Temporal wire value, `text` and `resolved`.

The service observes comments for a supplied document and Composition. The `add` operation supplies `at`
and `text`. The `update` operation supplies the previous comment, replacement text and resolution state.
The `remove` operation supplies the previous comment. Updates and removals require the current value to match.
The project caller chooses the subject and retains its own document lease.
