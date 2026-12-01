# Feedback

Feedback owns durable review notes within a Project Boundary. Studio opens the default document at
`feedback/project.feedback.json` through the Project document registry. The file is created on the first
saved comment. The same document can hold comments on several SVML files and on their individual Compositions.

A comment carries a stable ID, a project-relative SVML document path, a Composition ID, an exact rational
timestamp in that Composition, text and a resolved flag. Studio uses the current edit grid only to choose
which frame to show for that time. Comments stay at their authored times when the edit rate or cut changes.
Moving a document or changing its referenced ID requires updating the references that point to it.

The Feedback service shares one writer per open document. Each mutation reads the current file and writes a
replacement atomically. Replacing or removing a comment checks the expected previous value. The writer also
checks the observed file version before replacing it. Feedback commits independently of the SVML edit history.

Studio's Review mode uses the current Programme to display frames. Starting to write pauses playback and
captures the time under review. The timestamp control can capture a new position before sending.
The comment list can be filtered by resolution state. Its time buttons and the playback controls seek to review
positions using the current timeline grid. If an edit shortens the programme, a jump clamps to the last available frame.

[Current format and operations](../packages/feedback/README.md) ·
[Studio transport](nle-studio-api.md#评论)
