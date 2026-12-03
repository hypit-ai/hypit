# `@hypit/nle-studio`

The Hypit NLE Product Session backend and browser client. A session leases one SVML Project through its
`ProjectHost` and exposes finite same-origin projections to the browser client.

The package is an NLE product adapter, not another document owner. Project edits pass through `NleEditingSurface` to the
Project Service. The session owns Composition navigation, Track locks and Track layout linking. Selection, playhead and zoom stay in the
browser session. File reads, atomic writes and explicit reload belong to owner Providers in the local product adapter.
The Media catalog is the ProjectHost's shared Project Media Service; preview state arrives through its selected
Executor port.

The browser presents the editor in the viewport assigned to its Product Session.


Interactive Inspector and spatial previews use backend-owned Editing Surface drafts through `POST /api/draft`.
`begin` pins a document revision; `replace` supplies the latest complete semantic intent; `commit` accepts the final
payload as one undoable transaction; `cancel` discards it. The browser coalesces waiting input. Text, sliders, curves,
color wheels, color pickers and spatial gestures use this path. Preview consumes immutable candidate snapshots;
export reads accepted edits. Drafts do not change SVML, dirty state or undo history.

Accepted edits save asynchronously through one writer per shared document. The edit queue does not await disk I/O.
Save status and failures are visible; I/O errors can be retried and external-file conflicts require explicit reload.
`openNleStudioProductSession` accepts `autoSave: { delayMs }` (default 200 ms), or `autoSave: false` for a manual caller.
Closing an autosaving session flushes accepted edits. Unsaved edits are held in memory, without a crash-recovery journal.

Build and open the included project through the shared Hypit Host from the repository root.

```sh
pnpm build
pnpm studio
```

Use the distribution's `hypit` command to select another project.

```sh
hypit nle open edits/main.svml --project /absolute/path/to/project
```

Select an SVML document inside the Project Boundary. The session starts at the root Composition, with the document's edit rate.
The shared Host publishes its loopback address on startup.

Current production behavior opens a finite Product projection, renders the Timeline, Canvas and Inspector, accepts
guarded commands, explicitly saves or reloads owner documents, imports local browser files, projects the shared Media
catalog and exposes delivery Actions when an `HtmlVideoExecutor` is injected by the distribution. `POST /api/observe`
selects one finite projection. Mutations return compact receipts, and the browser rereads only invalidated projections.
`GET /api/events` publishes document edits, Media Catalog changes and Delivery progress. On connection or reconnection,
Studio reads the current open projection.
The creation browser reads one catalog of the Project's selected offerings. Each card belongs to one tab.
A package can declare several cards for one symbol, each with its own initial values, title and optional preview.
The Project manifest selects the card IDs. Studio owns subcategory labels, resolves package title translations,
and displays a package poster with optional silent hover playback through Session-owned resource URLs.
Components, Adjusts and Transitions materialize through their timeline operations. Process cards can be
dropped onto compatible clips, or applied to the compatible selection with the add button. An Adjust with an
item recipe can also apply a Process when dropped on a compatible clip.
With an empty selection, the Inspector shows the active timeline's name, canvas dimensions, aspect ratio and
programme duration, along with the edit rate of the SVML document. Timeline name and canvas size are edited here.
Selecting a clip opens the controls available for its role and source. Placement and trims are edited on the
Timeline. A clip's context menu can disable or enable it while its relationships permit the operation. Attached Processes
expose their own timing and parameter form in chain order. Studio presents a package's root form in a named section
and owns the secondary tabs for subtitles and the standard adjustment panel.
Timeline drops use `POST /api/operate`. Studio resolves the selected Items, compatible unlocked Tracks, collisions
and Track creation in one guarded edit.
Dragging the full contents of contiguous Tracks into a gap moves those Tracks together. Track headers and gaps
can be used to interleave Picture and Audio Tracks in the SVML Composition's Track order.
The same endpoint applies trim, multi-Item split, and removal. Callers can close a gap or ripple-remove a
contiguous interval by selecting an explicit Track scope.
The `timeline-cuts` observation reports which selected Items the playhead crosses and which cuts can apply to
that entire set. Trim keeps Group membership, and split leaves both pieces in the original Group.
The Timeline reports the legal exact time range of each trim handle. Both projection and mutation use the resolved
source time and the Item's time maps. Move keeps those maps intact. Trim changes the visible window, and split
preserves its source coordinates in both pieces. Splitting outside a Transition window keeps the Transition on
the piece beside its cut. Selecting an Item exposes a Roll handle where its edge shares a Transition. Roll keeps
the transition duration and moves both clip edges within their legal ranges. Selecting the Transition exposes
two duration handles that resize its window around the cut. Stripes mark where the Programme holds a boundary
frame. The endpoint also supports timed source slip and end-edge ripple trim. Media, Component and
Composition materialization can insert at a boundary by supplying an explicit destination and `insertTracks`.
Callers can retime a single affine source window while keeping its source interval and the Item's left edge,
or insert a held Picture from a sampled Media Item
with `media.freeze`. Freeze samples and inserts a Picture-only `media-frame` Present at the same frame on the Item's
`picture` role Track. The selected Item must be outside Groups and may be Matte content. Its sample stays fixed
through trims and splits. Freeze moves the right piece and the linked suffix by the hold duration in the same
transaction. Fragments and the new Media Frame keep reading their original Matte source in place. The resulting
timeline must preserve Matte coverage.
The speed curve editor accepts source-anchored positive speeds on timed Media and Composition Presents with a
supported forward source mapping. This includes audio and audiovisual clips. The editor derives its points
from the saved mapping. A Composition's split and inward trim retain the mapping and change its visible read
window. The Inspector previews the proposed duration and checks the draft before Apply commits it to the owner; asynchronous saving writes SVML.
Studio handles Cmd/Ctrl+C, X and V through the session clipboard. Paste preserves relative timing and complete
audiovisual relations and Groups within the open NLE document. Dragging a Group member moves the whole Group.
The Group control can create a Group, remove selected members or dissolve the selected Group.
Studio can compound a selection across Tracks when its replacement preserves Picture order and Audio processing.
The outer Composition Present stays on a Picture Track and reads both the child canvas and mix. A dual-signal Media
Present can be detached into two separate occurrences of the original asset in one undoable edit.
Entering a nested Composition follows the Item's source time. Returning restores the parent playhead. Making the
inner Timeline independent retargets the same Item to a copied definition. Exploding a full-duration occurrence
with identity time and layout restores its inner Tracks and relationships at the parent position.
Paused scrubbing and frame stepping reuse the active Composition's Picture Programme in a sandboxed browser
frame. Source media load on demand. Candidate and accepted edits install versioned structured updates into that
same document, then acknowledge painting at the current playhead. Play advances the same document using native video
decoding where the source mapping permits it. The browser queues bounded PCM mixes on its audio clock. Exact
single-frame PNG and MP4 review Actions use the selected Chromium and Media toolchain.
The Host frame path uses an asynchronous preview session across edits. Content revisions and frame-demand sequences
are explicit; a newer demand replaces pending work and suppresses stale results. The renderer process and bounded,
file-versioned source cache survive updates. The completed-picture cache follows actual materialized picture changes.
Audio preparation starts only when playback requests an audio buffer.
During playback, the Timeline turns a page at the right edge. Horizontal scrolling or zoom disables following
for the current run, and pausing leaves the viewport where it is.

The Media card's add button and double-click place the accepted asset at the playhead on a new top Track. The
structural Canvas displays accepted image and video resources in their Present Item layout.

Dropping files from the operating system into the Media bin imports them into the open folder. Dropping them into the
Timeline imports them into the library root and places them at the playhead. One Timeline edit creates separate new
Picture and pure Audio Tracks at the top as needed. Picture appears above Audio, with each Track's media in drop order.

At session open, the backend assembles the selected packages' NLE Component definitions, authoring and Inspector
presentation contributions into the existing Editing Surface contracts. The browser creation bin projects selected
Component, Process, Adjust and Transition offerings. Creating one sends an explicit
guarded materialization request; subsequent Component and Operator parameter edits use the package's Inspector and
authoring contributions.

The Filters tab lists picture look presets. The Adjustments tab lists selected picture control and grading
offerings. Standard adjustments expose basic colour controls and an optional 3D LUT on the same timed Adjust Item.

Styles and Animations apply selected package Process offerings to compatible selected Presents. An offering can
provide an initial edge alignment, such as a fade pinned to the Present's end. The Inspector exposes each signal's order,
enable state and available parameters. Callers can enable, move or remove an exact Process through `POST /api/operate`.
Select a Process in the Inspector to align its Control interval to the Present start or end and set its duration
in edit frames through `process.timing`. The clip trim handle moves the Present edge and its aligned interval together.
Select a Timeline Transition to set its centered duration or remove the relation. A
Transition offering can replace the selected relation, or create a relation from two Items at a direct cut. API
callers can also specify a Picture Track and a frame to identify the cut.

Component packages may declare Media inputs dynamically from occurrence parameters. The Inspector presents
compatible Project Media for each slot and submits a guarded bind or unbind. A Component materialization caller
can also supply accepted Media identities by slot in the initial operation.

Inspector contributions may project stable finite collections, scalar fields and row actions. Studio addresses
the projected field or action and the backend runs the package reducer on the current value. The Jensen caption
package publishes one form with a timed-text collection for words and exact source intervals, followed by
style controls that can write to an occurrence or its named Project parameter record. The subtitle “List” page
selects a caption and seeks to its start. Ranking uses the standard repeatable foldout collection and Media
input picker for ordered entries.

Under the Product Session URL, `POST /api/operate` handles Media, Component, Adjust, Transition and Composition
materialization and audio detachment. Studio converts session frames into exact NLE time and submits one revisioned
transaction per operation. Session-owned resource URLs at `api/resources/:token` support `GET`, `HEAD` and single
byte ranges.

`POST api/media/import?name=...` accepts one raw file body. The loopback adapter stages the upload, invokes the same
serialized Project Media adoption Action available to CLI and native callers, and deletes the staging file. The
accepted bytes and Media Asset manifest are copied below the project's `media/` collection. Import and NLE placement
are independent operations.

`POST /api/actions` starts frame preview, playback preview or delivery at the accepted Project revision. `GET
/api/actions/:handle` observes the Action and `DELETE /api/actions/:handle` requests cancellation. Completed
results have Session-owned resource URLs. The Preview observation supplies the Session Programme document URL
for seeking and continuous playback. Media, exact source frames, and audio buffers use generation-scoped URLs.
The Hypit Host accepts
`HYPIT_FFMPEG_PATH`, `HYPIT_FFPROBE_PATH`, `HYPIT_CHROME_PATH` and `HYPIT_ELECTRON_PATH` for explicit executable
selection and otherwise uses the local implementations' ordinary defaults.

Media thumbnail, storyboard, waveform and audio audition use the same Action endpoints. Supply an Asset identity
and the current Media Catalog generation. Timed views take positions on the Asset's Media clock.
The `programme-waveform` Action takes the active Composition, both revisions and a Programme frame range up
to two minutes. It returns the peak PNG of the same mix used for playback and delivery. A waveform request can
run alongside a frame or playback request.
The Media list, audio source monitor and Media clips call `media.source-preview` through the same
project-local cache. The list and monitor use the full Media clock. Studio maps visible Timeline cells and audio
intervals through each Item's source-time projection. Filmstrip blocks supply frame tiles. Waveform blocks
supply peak data at the requested resolution and Studio draws it at the current display scale.
Composition and visual Component clips use `picture.source-preview` to draw transparent frames on fixed source-time grids.
Composition clips with Audio use `audio.source-preview` to read cached numeric peaks from the child mix. The
Timeline maps the visible interval through the clip's source time and paints these blocks with the Media waveform renderer.
Studio can request a denser grid while displaying the coarse samples. The Product Session reuses frames when the compiled
HTML program and resources are equivalent. Composition samples use the child clock and are shared across occurrences.
Component samples use the placed Item window on the owning Composition's edit grid. They retain the Component's Picture
extent, source mapping and Item-local controls.
When a viewport or source version changes, thumbnail and waveform requests without remaining visible demand
cancel their Actions and resource downloads, freeing the bounded preview lanes for the current view.

Each SVML Track declares its role. Text and subtitle Tracks display their Components' plain text when available.
Clip titles follow the Media display filename, referenced Composition name or installed package symbol
presentation. Studio chooses the appearance by Track role and draws source previews for Picture and Audio from Media
and compiled Composition or Component outputs.

Setting a Matte checks sources when requested. If there are candidates, the Timeline
highlights them. Otherwise the toolbar explains why no source is available and the playhead stays in place.

Studio autosaves Project edits to the SVML file.
The timeline playhead stops at the programme end and shows the final programme frame there. The timeline can
still display later editing-only Items. In the monitor, side handles
snap to the source window's aspect ratio, and rotation snaps at quarter turns. Red guides mark both snaps.
Consecutive canvas gestures can continue from the displayed placement while the next preview prepares.
When the file has changed on disk, Studio keeps the unsaved edits and reports the conflict. The notice offers to use
the file version and asks for confirmation before replacing the open edits.
The Timeline uses the Host’s resolved drop destination, trim ranges, and guarded operations.

The monitor prepares bounded two-second Picture windows around its requested programme frame and prefetches one
adjacent window during playback. It retains at most four windows, releasing evicted source readers and resource
leases. The page serializes content and window installations against its actual installed revision. Seeking and
playback keep global programme frame addresses; source requests carry the window identity and local sample index.

Picture window handoff pins the installed and incoming windows independently of prefetch. The running page
acknowledges each installed window by key before advancing the lease; Studio's iframe load is not that acknowledgement.
Window plans include the successor sample needed to derive playback velocity at their last visible frame, without
extending their display coverage. A window handoff within the same content generation does not pause media decoders.
The HTML terminal publishes only completed frames from its working scene into a persistent presentation buffer;
window installation and frame publication are separate acknowledgements.


The Timeline toolbar has independent **Snapping** and **Frame grid** toggles. Frame grid is on by default and
remembered locally. Turning it off allows subframe seeking, moving, trimming and splitting. Free pointer input
uses microsecond precision; snapping to an existing boundary preserves its exact rational time in either mode.
Alt bypasses the magnet without changing the grid. Preview still samples output frames. Editing requests carry
exact `at` positions and `delta` displacements; transition resize carries exact `duration`.
