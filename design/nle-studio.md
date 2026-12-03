# NLE Studio product adapter

> Status: current NLE Product Provider and browser adapter design.

## Boundary

NLE Studio is a Product Provider and browser adapter over existing authorities. The long-lived ApplicationHost launches
one NLE Studio Product Session against an existing ProjectHost and exposes its finite protocol through the selected
local transport. A Desktop tab, direct browser launch or Agent view presents that same product Surface.

```text
Desktop tab · browser · Agent view
        │
ApplicationHost
        │ Product Session lease
NLE Studio Product Session
  selection · playhead · zoom · pointer input
        │ finite product projection
NLE Studio backend
  ├─ ProjectHost context
  │    ├─ shared Project Media Service
  │    ├─ selected Package Environment
  │    └─ open owner-Service leases
  ├─ NLE Editing Surface
  │    ├─ NLE Project Service
  │    ├─ session navigation and Track locks
  │    └─ selected package contributions
  ├─ Studio preview Actions
  │    └─ injected HtmlFrameExecutor and HtmlVideoExecutor
  ├─ NLE Delivery Service
  │    └─ injected HtmlVideoExecutor
  └─ explicit SVML file persistence
```

The NLE session backend is the product composition root. It leases the NLE Project Service from the ProjectHost registry. The Editing Surface checks edits against session locks and forwards them to the Project Service. Closing the presenting
caller releases its Product Session lease without defining the ApplicationHost or ProjectHost lifetime.

The presenting caller mounts NLE Studio as one Product Surface. A product selector may choose among several installed
products, and the selected editor receives the viewport assigned to that Product Session.
The title bar has two preference controls beside the Hypit mark. The sun or moon directly switches light and dark.
During that switch, one shared palette progress drives the browser interface. Foregrounds reverse polarity near
the middle of the surface fade. Reduced motion applies the selected palette immediately. Regular control
transitions resume when the palette settles.
The language menu selects Simplified Chinese or English and rereads localized package presentation within the same
session. The browser stores both choices locally, with light and Simplified Chinese as defaults.
Studio saves committed document edits automatically and reports save failures in the workspace.

## Lifetimes

The Project Service lives for the open SVML document and may be shared by several Product Sessions. Each session
starts at the Project's root Composition and owns its navigation, Track locks and Track layout linking. If the active Composition is
removed, the session returns to the root. Studio assigns fixed row heights from Track roles. The edit frame grid
comes from SVML.

Selection, playhead, viewport and raw pointer input live only in the browser client. Validated candidate drafts
belong to the backend Editing Surface. Refreshing the page may
discard them without touching author facts. Timeline, Canvas and Inspector scenes are rebuildable finite projections.
Timeline zoom applies the new scale and scroll offset together. The ruler and media previews use the same viewport
as the clips and playhead. Wheel zoom holds the time under the pointer. The zoom buttons and slider hold the visible
playhead, or the viewport center when the playhead is outside it. Fit scrolls to the beginning of the timeline.
A playback run starting with the playhead in view advances the horizontal viewport one page when the playhead
reaches its right edge. Manual horizontal scrolling or zooming detaches that run from the viewport. Pausing or
finishing a run preserves the current view. Seeking from the monitor or with a keyboard shortcut reveals an
offscreen target. Dragging the playhead on the ruler scrolls at the pointer's edge. The playhead and time snap
guide are clipped to the visible track area beside the fixed Track headers. The scrollable timeline starts with a
small margin before frame zero for the centered playhead handle. The Timeline contains horizontal overscroll at both
ends. Studio's document also contains horizontal overscroll over toolbars and other editor surfaces, so an editor
gesture ends at the scroll boundary without starting browser history navigation.
In selection mode, clicking empty timeline space seeks to that horizontal position, including gaps between
tracks and space above or below them. Ruler, playhead and empty-space seeks clamp to the projected programme
end on the edit grid. The monitor shows the final sampled programme frame at that boundary. Editing-only Items
can still extend the displayed Timeline. Dragging from empty space starts marquee selection.
The Track header shows role, Picture, Audio, layout linking and lock in fixed columns. A diagonal slash marks a
hidden Picture or muted Audio signal. The layout linking control shows a diagonal chain in the normal icon color
when off and red when on. Tracks without applicable layouts show two separate links with the same angle and
outer footprint.
Enabling layout linking changes only the session. Subsequent layout gestures replay on each applicable frame,
and explicit layout field values assign that field across the Track.
An edit writes one transaction and can be undone together. The Inspector shows the affected count. Each Item keeps
its own source crop.

The Studio browser remembers the workspace split between the upper panels and the Timeline. Dragging the separator
changes both heights, with limits based on the space below the title bar. Studio follows that pointer across both
panels and saves the displayed proportion at release. Escape restores the proportion from before the drag.
Expanded preview temporarily uses both rows. The split is a browser preference independent of the project and
track arrangement.

### Pointer gestures

Studio tracks one direct pointer gesture per browser window. The window receives move and release events for
the originating pointer even when the browser retargets them. Losing element-level pointer capture leaves the
gesture active. Release samples the final pointer position and settles once. Escape, a browser cancellation
or a change of editing target clears the active draft. If a window loses focus or the pointer returns with
its button already released, pane resizing keeps the last displayed size and scrubbing keeps the current
position. Author edits and selection drafts require a release.

| Gesture | Result at release |
| --- | --- |
| Workspace and side-panel dividers | Save the size as a browser preference. |
| Timeline ruler and playhead, marquee in Timeline or Media bin | Update local playhead or selection. |
| Item move, trim, roll and Transition duration handles | Submit the final placement or boundary to the existing Timeline operation queue. |
| Track and Composition tab reordering | Submit the new order. The visible order includes released edits awaiting a receipt. |
| Move, resize and rotate in the preview | Submit the final spatial edit. Keep the displayed frame through Programme handoff. |
| Asset and offering drags | Resolve the release target and queue the appropriate Media or Timeline edit. Operating system drops use the browser's file drop event. |
| Speed curve point | Keep the proposed input for the Inspector's Apply action. |
| Colour curve point | Queue one edit on release. Keep submitted points visible until their revision appears in the Inspector projection. A point can be dragged again while the preceding edit is in flight. |
| Colour wheel and its sliders | Queue one edit on release. The disc moves both chromatic coordinates together. Submitted offsets remain visible through the Inspector handoff. |

The monitor and zoom range inputs apply changes as the browser produces them. Wheel scrolling and zooming
likewise update continuously. Gesture geometry, snapping and the edit each gesture proposes stay with the
surface that displays them. Backend candidate drafts pin the accepted revision and editing context; concurrent
owner edits invalidate that base. Released edits awaiting their receipt retain their local input display.
The NLE Service validates author edits against the accepted document.

Media catalog entries come from the ProjectHost's one Project Media Service. NLE Media references resolve through
that collection, which is also shared with the project's other Product Sessions.

Review mode uses the active Composition's preview and transport. Clicking the picture toggles playback.
Starting a comment pauses playback and captures the current frame's exact Composition time.
Clicking a comment row or its time seeks to that time on the current edit grid.
The ProjectHost leases the [Feedback Service](feedback.md) for comment reads and edits.

The Studio Session publishes a reusable Picture Programme for the active Composition, accepted Project revision,
edit frame rate, Media Catalog generation and files observed during compilation. Picture preparation is requested in bounded two-second windows; approaching a playback boundary prefetches the next window. At most four windows retain their sampling plans and source readers. Window-local array indices are explicitly mapped to the programme frame clock, and the programme duration remains unchanged. A change in an observed file
invalidates the Programme. The browser mounts the Programme in a sandboxed iframe. Paused seeks and frame
steps send the target edit frame to that document. The page installs missing windows using its actual installed generation, window and revision before rendering the target. It loads the sources required at that frame and acknowledges
after the Component runtimes, media and fonts are ready and the frame has painted. During a scrub it can supersede
an outstanding seek with the latest target.

Timeline projection gives the programme's exclusive end on the edit frame grid and the latest authored edit
boundary. Playback, preview timecode, seek and editor-position restore use the programme end. At that end the
monitor presents the last readable frame. Timeline viewport and trimming retain the authored range of controls,
including a Matte source or an Adjust extending past the programme.

Continuous playback drives the same Programme from the browser transport. Eligible forward video runs use the
native decoder and preload the next cut. Other runs ask for the closed source samples. The Studio Session provides
short PCM buffers from the compiled Audio Programme. The browser queues adjacent buffers on its audio clock and
uses that clock to position Picture and the playhead. A silent Programme uses the browser's monotonic clock. Pause
stops the queue and presents the selected frame through the paused seek path.
The preview keeps a bounded pool of recently used, paused native decoders for return seeks across cuts.
Timeline source previews also follow current viewport demand. When no visible consumer needs a running thumbnail
or waveform request, the browser cancels its Action and resource downloads. A request shared by another visible
occurrence remains active; cancelled sample positions can be requested again if the viewport returns.

Within the same Composition the mounted Programme keeps its painted frame while a replacement prepares the current
playhead. The browser confirms the handoff so the Session can release the retired document and its resources.
Track-lock changes reuse the Programme. The monitor selects the topmost active Item under the pointer using
its projected frame, including its rotation. The browser queues one guarded frame edit per release. A new gesture
can start from a submitted frame while earlier edits commit. Pointer geometry stays responsive locally; picture
changes use backend candidate snapshots and the same compiler and renderer as committed preview. The monitor keeps
its last painted frame until the newest requested candidate is ready.

Moving can align either axis. A side handle changes one dimension along the frame's local axis and keeps
the opposite edge fixed. Crossing that edge reflects the frame along the dragged axis. The preview collapses
to a line in a small snap band around zero. Releasing there commits the minimum size on the last established
side. Side crossing commits the new frame and orientation together. A corner handle changes scale around the opposite corner.
Side handles snap to the fitted source window's aspect ratio and mark the frame outline in red. The rotation handle
turns around the frame centre and draws a red guide through it at quarter turns. The Inspector edits the same angle.
The Composition and other active frames supply edge and centre guides. The current guide stays attached within
a wider release distance, and Alt temporarily disables snapping.
The backend spatial planner preserves authored crop, focal alignment, layout linking and matte semantics.
The outline follows pointer input immediately; the picture updates asynchronously from the candidate Programme.
Each Programme identifies its content revision and optional draft identity, base revision and sequence. Browser
responses cannot replace a newer content revision with an older one.

Video export is a Project-local `NleDeliveryService` Action. The Product Session starts it with the current
accepted Project revision. The selected Executor owns its FFmpeg/browser process tree. An active delivery retains a
disconnected browser Session until the Action ends or is explicitly cancelled. Explicit browser Session close
requires any unsaved document changes and active deliveries to be resolved. Application shutdown closes its Actions.
The Studio MP4 dialog lets the caller choose output dimensions, frame rate, quality, renderer and a project-relative
destination. It shows the renderer options and their availability reported by the Host. The Root Composition
supplies the default dimensions, rounded up to even pixels for MP4, and the
document's edit rate supplies the initial output rate. The default destination is `exports/<project name>.mp4`.
These settings apply to the delivery request. The dialog shows Action progress, allows cancellation, and shows the
saved project path and actual encoding path with a separate browser download when complete.

The browser's Media bin projects that shared catalog and displays the source duration on timed cards. The NLE
Project projection supplies the Media identities referenced by the document, including nested Compositions and
Component Media bindings, for the Added badge. A single card click shows the source in the monitor's shared
title, stage and transport. Images fit the stage as stills with disabled transport controls. Audio and video share
a source scrubber and show fractional seconds on the Media clock. Audio also seeks on the full-source waveform
drawn from the same Media source cache as the bin. The programme pauses at its own playhead. Opening a
media folder, selecting a Timeline Item or pressing Escape returns to that playhead. A Timeline seek returns to its
requested position. The Media card's add button and double-click place the asset on a new top Track at the
current playhead using the same placement operation as an operating-system file drop after import.
Media and catalog offerings share a compact drag card. Media show their thumbnail or waveform and file name.
Offerings show their category icon and title. Inside the editable Timeline, an offering or asset that places an
Item shows the floating Item. Leaving the Timeline restores the compact card. Process and Transition drags
carry the compact card while the Timeline marks their target. Media drops and existing Item moves share the Timeline hit geometry for
time, Track rows and gaps. The floating Item uses the Media source clock and keeps its shape over blocked
destinations. Component and Adjust cards use the same hit geometry, placement preview and insertion guide.
A Track gap creates a new Track at its displayed position and places the Item there in one edit.
A Media cut insertion shows its displaced suffix. Release validates the destination and retains the floating
Media Item until the accepted Item appears.
Dropping files from the operating system into the Media bin imports them into the open library folder.
Dropping files into the Timeline imports them into the library root and places the accepted Media at the
playhead frame captured on release. Studio submits one NLE edit with those Media references. The edit
creates one new Track per media role at the top of the Timeline and lays that role's Items end to end in
drop order. Picture sits directly above Audio when both are added. Both start at the captured frame, and
audiovisual Items keep their audio on the Picture Track. Undo
reverts the Timeline edit. Imported Media retain their independent Project lifetime.
The list displays a full-width preview per asset. Video rows select frames from the shared source preview
cache, and still images repeat the same image. Both fill portrait tiles with a centered crop. During a cold
request, a strip keeps its geometry and shows the media icon. Audio rows and grid cards select the resolution of
Media waveform blocks from their available width. The browser lazily requests preview samples near the viewport
and reuses decoded blocks across Studio surfaces by Media identity and accepted source version.
The Import source also projects the shared Media library tree. Library edits publish
a separate observation invalidation, while asset references and preview resources retain their addresses. See the
[Studio API inventory](nle-studio-api.md#左上角素材区) for the current placement and import paths.
Dragging from empty space selects intersecting media and folder cards and scrolls near the viewport edges.
The selection belongs to the browser's Media bin. Pressing the pointer elsewhere in Studio clears it. Source
Preview keeps its own current asset.
While the first Programme frame loads, an accepted
image or video resource may be shown inside its Present Item's layout as source identification. This is a direct media
resource projection, not Component or Operator evaluation and not an audiovisual preview frame.

For the [source preview cache](media.md#source-preview-cache), the NLE projection supplies the Media Asset
reference, source version and Item source-time mapping. Studio maps the visible Timeline range through that
projection and asks the Project Media Service for source samples. The Media list uses the full Media clock.
Both use the same filmstrip and waveform renderers and Action transport. A Media Item can project Picture
and Audio previews together. Its waveform fills an Audio Item and overlays the bottom of a Picture Item carrying
Audio. Materializing a video with an accepted Audio member includes that Audio by default. A detached audio
occurrence displays the waveform on its own Audio Item. Filmstrips paint a subtle checkerboard behind each drawn
Picture sample to show its transparent pixels. Media cards use the same backdrop within the fitted picture bounds.
Empty cells and margins retain their neutral background. Sampled resources retain their alpha. Picture cells on the Timeline use the
interpreted source aspect ratio at the strip height, bounded to 1:2 through 2:1. Sources outside those limits use
a centered cover crop. Stills repeat. Studio draws the audio envelope at fixed source-clock positions and
prefers the finest tier that covers the displayed range. The shared waveform renderer uses a cube-root scale
for peak height so quiet signals remain readable in compact bands. A coarser tier can stay visible during refinement.
When the tier changes, Studio blends the envelopes at the same source times. Recently visible Items retain
their painted previews on leaving the viewport.
The visible Timeline prioritizes first pictures and waveform overviews, then prefetches first pictures just
outside the viewport. A filmstrip starts with a small source-clock sample request and fills additional intervals
as they arrive. Long waveforms can paint an overview before their finer blocks finish. Requests shared by visible occurrences coalesce by source and
resolution. The viewport withdraws unsent demand on scroll. Media, rendered Picture and rendered Audio requests
have independent in-flight limits within the browser budget, and one refinement can run at a time. Studio
uses Action completion events to fetch results and checks outstanding Actions when its event stream reconnects.

Timed filmstrips and waveforms use the current Timeline window, including a trim in progress. Media and
Composition previews slice the projected source clock with the same time mapping rules as the committed trim.
A Component's preview can hold the frame at its committed edge while the extended window is being edited.
Studio requests
a denser fixed source-time grid as the displayed cells cover less source time. Each cell uses the finest
available sample for its position, then a coarser or retained sample that covers the same position. A pending
cell borrows the nearest available picture on the same source clock. Resolved cells display as samples arrive.
Borrowed pictures remain presentation-only. Authored gaps and resolved transparent frames preserve their
coverage. With no picture available, the strip shows its placeholder or neutral background. An Item drag
carries a copy of its painted filmstrip through the drop until the accepted placement is available.

Composition and visual Component filmstrips use `picture.source-preview`. The Product Session samples stable
intervals at the requested density and captures a representative frame on the edit grid. A Composition uses its
own clock, canvas and internal processing. The parent Item's source-time mapping selects intervals. A Component uses
its placed Item's window on the owning Composition clock, including its exact source mapping and Item-local controls.
The renderer supplies the Component's own Picture aspect ratio. The Timeline applies the same aspect bounds to
Media, Composition and Component sources. A fixed Component Picture covers the whole Item with one sample.
A Transition appears as a selectable light band centered on the common cut of two Picture Items. Its committed
window and cut are projected by the Surface. The band overlays each Item's own filmstrip at its original source
scale. Stripes mark the portion for which the incoming Picture holds its head or the outgoing Picture holds its
tail. Studio uses the same moving Picture extent computed for Programme playback. The compiler can also report
how far a Roll can move the cut within the current affine read and readable source interval. Within that range,
Studio updates the stripe lengths during the drag. Beyond the range it holds the stripe at the last supported
boundary until the current Programme supplies a new extent.
The band shows its own name and duration in the label row. Items and Transitions use the same label layout inside
their visible windows, with a start inset and a narrow trailing inset. Badges, name and duration flow from the
start and clip at the trailing edge. A Transition's endpoints exclude the same window from their labels, including
during Roll and duration previews. Clicking the band selects
the Transition and opens its Inspector at the current playhead position. Its paired edge handles resize the
duration symmetrically about the existing cut, using the admissible time range from the Timeline projection.
The Inspector shows effect parameters declared by the Transition's package.
Rejected edits report their error in a
non-modal notice and keep the selection available for inspection. Clicking empty Timeline space or pressing Escape
clears the selection and returns Item focus to the Timeline surface. An active gesture consumes Escape first.
Text and subtitle Items show their authored content as a compact label. Filter, adjustment and effect Items use the same
compact layout and show the Item title. Studio uses a clapperboard for Media, blocks for Components, a paintbrush
for Styles, a two-point curve for Animations, overlapping circles for Transitions, a palette for Filters, a pipette
for Adjustments and `fx` for Effects. Media thumbnails identify the kind of each file.

The library toolbar orders Media, Components, Text, Captions, Stickers, Shapes, Styles, Animations,
Transitions, Filters, Adjustments and Effects. Tabs are evenly spaced in a full-width horizontal
scroller. Double-chevron paging buttons slide in over a fixed distance at edges with hidden tabs, both when
scrolling and when resizing the panel. Each button clips the strip along its exposed width, leaving the
scroll geometry fixed. Keyboard focus brings a tab into view. The selected tab identifies the catalog.
A fixed-width sidebar shows the current category within the selected tab. Catalog content shows a search
field and cards with one visible title each. Grid cards retain their width as the panel resizes and wrap
into the available columns. The Media tab also shows the import action, view controls and folder breadcrumbs.

Studio uses warm sand for text and gray lavender for subtitles. The named processing clips use quieter fills:
sage for filters, steel blue for adjustments and muted plum for effects.
Each theme pairs the fills with a
readable label color. A rounded outline and short trapezoid grips centered on
the edges identify the selection. The grips use a dark outline and light fill in both themes. Each grip's hit area fits
inside its Item's projected time span. Narrow Items yield space to direct selection and movement. Handle hit
testing follows Track order. Track icons and Item labels also identify the roles.

Requests are validated against the current Project revision, Media Catalog generation and Studio file generation. The compiler selects an
entry within the authored Project so contributions retain the Project context. The session fingerprints the resulting
HTML Picture program and staged resource identities. Equivalent inputs reuse the same PNG samples across revisions.
Each document covers up to 120 sampling intervals. A bounded set of capture pages opens on demand and closes after
idle. Captured frames preserve alpha. An uncovered interval, a capture error and a pending sample have distinct
results. The browser caches each successfully decoded block, including when another resource in the same Action fails.

A Composition occurrence with an Audio appearance and a child Audio output uses `audio.source-preview`.
Studio compiles the child's Audio programme and the local Media executor measures the mixed PCM on the child's
clock. The session caches numeric envelope blocks by compiled programme, source file versions, resolution and
block index. Occurrences select blocks through their source-time mappings. Occurrence placement and parent Audio
processes apply to playback separately from the shared source waveform. The waveform is painted by the same
browser renderer as Media waveforms. A child with audio tracks and an empty picture canvas can be placed on a
Picture Track and contributes a transparent picture.

Media, Composition and Component Picture Items share the same background and overlaid label row. Fixed-size
badges show nested Composition, Matte content and source, Layout consumer and source, then Group membership.
Drag previews use the same badge strip. Matte content uses a half-filled circle, and the Matte source uses a dashed
circle. Selecting either Matte endpoint outlines the directly related Items.
On one eligible unmasked Item, the clip context menu offers Matte source selection.
The Host lists Picture Presents that cover the content time range and satisfy the relationship rules and current
Track locks. Studio enters Timeline source selection when the observation has candidates and otherwise displays
the result in the Timeline toolbar while preserving selection and the playhead. During source selection, every
timeline object uses the same display states for the current content,
eligible sources and ineligible objects. Only IDs returned by the Host are eligible sources.
Selecting a compatible Timeline Item sets the selected Item's source. Clicking Timeline
space or an ineligible Item dismisses the picker and preserves the selection and playhead. Clicking outside the
Timeline editing area, pressing Escape or using the prompt's cancel control also exits source selection.
The menu for a single content Item with an existing Matte offers removal.
This addresses the Matte for the selected content even when it also supplies a source to other Items.
Binding and removal require both endpoints to be unlocked. Each operation commits
one guarded Project transaction and preserve both Items' placement.
The clip context menu links the selected Items when every touched Group is fully selected. A selection within
one Group unlinks just those members, including dissolution when the remaining membership falls below two.
Selecting an entire Group unlinks all of its members. Group commands respect the session's Track locks.
Command or Control with G applies the link action. Adding Shift applies the unlink action.
Every timeline Item displays its badges, title and timeline duration in that order, including while it is dragged.
The duration follows the current edit window, including boundary previews. The labels take their natural widths and
are clipped at the Item's right edge. The Picture preview occupies the Item body and a source waveform can overlay its bottom edge.

### Catalog and property panel

The session assembles NLE Component definitions, authoring and Inspector presentation contributions from the
ProjectHost's already selected Package Environment. The NLE contracts validate and index those process-local
capabilities; ProjectHost does not interpret them. NLE Studio additionally owns the finite `hypit.nle-component`,
`hypit.nle-process`, `hypit.nle-adjust` and `hypit.nle-transition` catalog contracts. NLE Studio Host projects
one list of entries. Each entry has one `category` for its library tab and a `kind` for its materialization action.
One card represents a package-declared offering, addressed by package name and offering ID. Several offerings can
use the same symbol with different initial values, placement recipes and previews. In Jensen, Fade In and Fade Out
both use the `fade` Operator. One starts at the head and raises opacity, while the other starts at the tail and lowers it.
The Project manifest selects which declarations to show. Studio projects their metadata and calls the appropriate
guarded materialization operation.
Studio filters by the projected category. Studio owns each tab's eligible subcategory IDs and their localized
labels. An offering can choose one optional subcategory within its tab. Every offering appears under All.
The Host reports unrecognized subcategories in the catalog projection diagnostics and keeps those offerings in All.
The offering can give a literal title and a message key in the package's locale dictionaries. The Host resolves
the requested locale, its parents, the package's default locale and then the literal title.
An offering may include a package poster and optional silent motion preview. Studio displays the poster in the
same fixed card frame as the category icon. Motion starts after a short mouse hover, replaces the poster once
playing, and stops on pointer exit or drag start. Reduced-motion preferences keep the poster in view.
Unavailable preview files produce catalog diagnostics. An unavailable poster uses the category icon, while an
unavailable motion preview keeps the poster. Catalog resources use the Session's resource route and are released
when the Session closes.

The [library layout](distribution.md#library-layout) orders each tab. The sidebar and the content list the
Project section first, then the sections the [Distribution Index](distribution.md#distribution-index) defines
for that tab, and selecting a sidebar entry brings its section into view. A card in an index section shows the
indexed title and poster and whether the Project has selected the offering. Adding or dragging a card the Project
has not selected first [acquires](distribution.md#acquiring-an-offering) the offering, which then joins the
Project section and takes the normal add and drag operations.

Studio holds no library state. Sections, cards and their acquired state are projections of the ApplicationHost
index Observation and the Project's Package Environment. Every card action is a
[Host operation](distribution.md#host-operations-and-callers) that CLI and Agent callers start the same way.

Sticker and shape Items use the standard label layout. A shape used as a Matte source retains its Track role and gains the
usual Matte badge. Each Component definition assigns its symbol one Track role, states its readable
source time, and supplies a `readText` function for text and subtitle. Offerings for the same symbol share that role.
The Components tab shows the general `picture` role. Text, Captions, Stickers, Shapes and Effects show Component
offerings with their corresponding Track roles. An Adjust offering declares a `filter`, `adjustment` or
`effect` role, which determines both its tab and its destination Track role. Filters offer named looks with author-defined controls.
Adjustments offer a neutral starting point and presets of the [standard adjustment parameters](nle-picture-adjustment.md).
Each standalone Process offering declares a `style`, `animation` or `effect` category. Effects can therefore contain
picture-producing Components, Picture or Audio Adjusts, and Processes that attach to compatible Items.
The Process category classifies the offering only. SVML stores the attached Operator, parameters and Control timing.
See the [Picture Track roles](nle.md#filters-adjustments-and-effects).
Dragging a Process card onto an unlocked Present with the required signal highlights that Item and appends the
Process to its signal chain on release. While dragging, a target Item, existing Transition or Track uses the same
theme-relative fill. Red guides mark an insertion boundary, a new cut or a snap position. Dropping outside an
eligible Item cancels the drag. The offering's Control
timing determines when the Process runs on the Item. The add button applies it to the compatible selection.
Adding an Adjust offering to the timeline materializes its named Adjust. An offering with an explicit
`onItem` recipe can also be dropped on a Present with the specified signal to attach a Process from the same card.
Applying a Process to several selected Items validates the full target list and creates one undoable edit.
Selecting an entry invokes the matching NLE materialization planner. The package owns
the exact Component or Operator symbol, closed initial parameters and declared defaults. A Component offering can supply a concrete
layout or a synchronous layout function of the destination canvas. Studio validates the resulting concrete frame and NLE persists it
with the occurrence.

The [Inspector design](nle-studio-inspector.md) maps selection states to their property panels and records the field
owners and current gaps. The [NLE Editing Surface](nle-surface.md#field-display-and-writeback) defines the finite
field and row action writeback contracts.

Studio uses the same trim and split gestures for Media, Components, nested Compositions and Adjusts. Readable
Source or Control time determines how far the trim handles can extend. NLE slices attached Process Control
relations as part of the Item edit.

## Local protocol and persistence

Timeline dragging supplies selected Items, an anchor Item, an exact time delta and a Track or gap. Nearby opposing edges
on the destination Track take priority when snapping. Studio sends the two Item identities for this alignment and
resolves the displacement from their exact NLE times, including boundaries between edit frames. While the pointer is
down, `observe({ kind: "timeline-drop", drop })` runs the same planner against the current revisions and returns the
destination Track or gap for the highlight. The browser draws the time guide from its current snap target. A held
target has a larger release distance than its acquisition distance, both measured in screen pixels. Releasing the
pointer submits `timeline.drop` through `POST /api/operate`. Studio follows Composition Groups and connected Transition and Matte
endpoints, computes one exact time displacement and keeps each source lane together in relative visual order.
It searches compatible unlocked Tracks with room for the moved Items and allocates new ones when needed. A gap drop
of every Item on a contiguous block moves those Tracks together to that gap. Dropping inside the block keeps its
order. Studio displays the Composition Track list from top to bottom. Track-header reordering and gap placement
translate that order into SVML Track commands. The Track header drag carries a snapshot of the row with its
current filmstrips and waveforms. The dragged row's center determines the highlighted insertion boundary. A
released reorder immediately updates the displayed rows and enters the same queue as Item and tab moves.
Project Track and Item edits commit as one guarded transaction.

The eye is enabled on Picture Tracks. The speaker is enabled on Audio Tracks and Picture Tracks carrying Audio.
An available signal switch that is off
shows its alternate icon in the accent color. A signal absent from the Track shows a minus within its icon. Each switch
writes its corresponding SVML Track signal and updates the Programme. The lock protects edits to the Track within
the current Studio Session and disables its signal controls.

Right-clicking a selected Item addresses the editable selection. Right-clicking another Item addresses that Item
alone. The menu offers audio detachment, freeze, Group and Matte editing, and compound creation according to
that selection and the playhead.

The Timeline also submits trim, split and remove through `operate`. Split cuts the selected Items that cross
the playhead and commits them together. Group membership follows split pieces. Remove deletes the explicit selection,
its incident audiovisual relations and affected Group memberships.
An edit that leaves a previously occupied Track empty removes it from the document in the same transaction.
Undo restores the Track and its original position along with the Item edit.

Direct movement and edge gestures take their final position on pointer release. Studio queues completed gestures
in order and submits each with the current accepted Project revision. The visible position of a submitted Item move
can start another move while the receipt is pending. Studio resolves that next position against the Item in the
latest accepted scene. Small vertical motion during a horizontal drag keeps the Item on its Track. Out-of-bounds
and incompatible targets show a dimmed draft and clear the placement guide. Item edge drafts stay
visible until their operations settle. Inspector reads run independently of that queue. An observed external
Project change invalidates gestures authored against the preceding view.

Callers can close a gap at a frame or ripple-remove a contiguous selection by naming the Tracks to move.
The planner resolves the exact gap edges and shifts following Items once. It rejects an occupied gap and any
edit whose linked members would need to move outside the named Tracks or across the gap boundary.

Studio's session clipboard holds explicitly selected Items, exact relative placements and complete Transition,
Matte and Group membership within one NLE document. Paste creates new Item and relation identities at the
playhead. It reuses the original Tracks if their current ordering, locks and occupied Picture ranges permit it,
or creates a new ordered set of Tracks in the active Composition. Items and complete copied relations and Groups
commit in one Project transaction.

The clip context menu groups compound creation, entering the inner Timeline, making the inner Timeline independent
and exploding the occurrence. The `composition-actions` observation uses the same planners as the edits and
reports a blocked command's diagnostic.

Compound creation moves explicitly selected Present Items on unlocked Tracks into a Composition with the
same canvas. All affected Transitions, Mattes and Groups move with their full membership. Track order, Item order,
relative time and gaps are preserved. The parent uses one full-duration identity-time occurrence. Creation and
explode use the same placement rule for a replacement Item or ordered Track block. Overlapping outside Picture
contributions and Audio Adjusts constrain its position according to their original processing order. Multiple
selected Tracks create a parent Track at a valid boundary.

Make-unique copies the referenced Composition graph once per reachable definition and retargets the selected
occurrence in one edit. Its placement, time, layout, relationships, Project Media references
stay with the occurrence. Explode replaces a full-duration occurrence with identity time and layout with a fresh
copy of the inner Track contents, preserving their order and placing their times relative to the outer start.
The expanded Tracks preserve the effective Picture and Audio switches and may contain Presents with local Processes. An active outer
Process, outer Transition or Matte, or an inner Adjust blocks the edit. Expanded audiovisual relationships receive
fresh IDs. If the occurrence belongs to a parent Group, the expanded Items take its place in that Group.
Otherwise its copied inner Groups retain their separate membership. The source definition remains available in
the Project.

The tab bar follows SVML Composition order. Dragging a tab by its name reorders it at the marked boundary
and writes one `composition.move` transaction with Project undo and redo. The insertion guide and release use
the same drop area, which includes a margin above and below the tab bar. Released moves immediately update the
displayed order and enter the gesture queue. The active Composition and Root are selected by ID.
Dragging near the edge of an overflowing strip scrolls it horizontally. At either end of the strip,
the pointer can target the first or last slot directly. The divider and add button stay beside the strip. Dropping over
them appends the tab. Clicking the add button creates and opens a Composition.
With no clip selected, the Inspector edits the active Composition's name and canvas size. The Root Composition
tab shows a house icon before its name. A Composition tab's menu selects it as the Project Root or deletes an
unreferenced Composition other than the Root.
The menu can place the tab's Composition as a referenced Present at the active timeline's playhead. Studio offers
insertion for enabled audiovisual content when the reference is acyclic. Creating a copy opens a new Composition with
its own copied nested definitions, Tracks, Items, and relations. Copied Items retain their Project Media references and carry their own parameter values.
Selecting another tab opens it directly and starts a fresh navigation path.
Entering a Composition occurrence from the clip menu or by double-clicking evaluates its exact source-time map
at the parent playhead. A frame outside its window or an uncovered interval enters at its first readable position.
The Studio Session records the parent's playhead and restores it on return.

The loopback server serves the client build opened with its Studio adapter and same-origin JSON operations for
finite observation, guarded Surface commands, drafts, save and reload.
`POST /api/draft` exposes begin, replace, commit and cancel. Text fields, numeric controls, color controls,
curves and spatial gestures submit semantic candidates; release or blur submits the final payload. Browser reload
discards an unclaimed draft whose raw input no longer exists. `POST /api/observe` accepts the Product Session's
finite observation union. Initial `open` contains
status, Timeline, Canvas, Composition navigation, Item-to-Media projection, Media, Catalog, Preview and delivery
availability without embedding either complete owner document. Inspector observations are keyed by Item or
Transition identity. The protocol carries the Project revision.

Every accepted mutation returns one compact receipt containing current Project status, whether the Project changed, invalidated
projection names and an optional result address. The browser retains unaffected projections and rereads only the
invalidated Timeline, Canvas, Media, Catalog, Preview or delivery observation. Inspector is reread only for the
selected Item when invalidated. `GET /api/events` streams NLE Project and Studio session changes, Project Media Catalog
generations and Action progress. The browser rereads the finite open projection on connect or reconnect and
rereads invalidated projections on live edits.

`POST /api/actions` starts a frame preview, playback preview or delivery. `GET /api/actions/:handle` or
`observe({ kind: "action", handle })` reads current state. `DELETE /api/actions/:handle` requests cancellation.
A completed Action exposes a Session resource URL. Frame preview captures an exact PNG for callers requesting a
single image. The playback preview Action produces an exact MP4 review interval with programme audio.

The Preview observation includes the active Composition's Picture Programme URL. The session adapter serves
`api/programme/:generation/index.html?frame=...`, window-scoped `windows/:window/source/:id/:frame.png` samples and programme-clock `audio/:frame.wav` buffers. The page requests missing windows through `update.json`, carrying its installed generation, window and revision.
Versioned resources use session-scoped `api/programme-assets/:key` URLs, retained by installed and installing programmes. The browser sends paused seeks and continuous play frames through the document's message channel.
After a paused seek paints, the browser receives an acknowledgement and
uses `POST api/programme/:generation/activate` to confirm the visible generation.
When browser Picture rendering needs a Host frame, the Studio monitor owns one `HtmlPreviewSession` across
Programme generations. It accepts explicit content revisions and submits monotonically sequenced frame demands.
Only the latest demand may publish. Retiring a document closes its document resources, while the monitor keeps
the renderer process and versioned source-pixel cache. Clearing or closing the monitor closes the execution session.
Picture preparation requests only Picture lowering. Audio lowering and executable validation begin on the first
explicit audio-buffer request for that generation. Both paths use the same immutable candidate or accepted NLE snapshot selected for that Programme.
Explicit frame review Actions and export continue to read accepted owner snapshots.

The [incremental preview protocol](html-video-delivery.md#增量预览协议) keeps one sandboxed iframe per Composition.
Studio requests a delta against its last installed programme and runtime revision, awaits installation, then requests
a frame before scheduling the next desired content update. Installation and presentation are separate acknowledgements.
It does not own Component dependency analysis or apply effect-specific DOM patches. Inspector edits
remain operations on backend candidate or accepted NLE parameters, with persistence independent from preview.

The same endpoint starts `media.source-preview`, `media.thumbnail`, `media.storyboard`, `media.waveform` and `media.audio-preview` against
one accepted Asset identity and Catalog generation. These operations sample the Asset's Media clock. Project Media retains
a bounded set of result resources within each view lease.
Delivery accepts a portable destination validated by its Service. Source Preview uses the selected Project Media
resource and its local media clock. Both preview modes display timecode at the current edit rate and provide a seek
bar in the standard and expanded monitor. Seeking the Programme pauses playback and moves the Timeline playhead.
Seeking a source moves only the source playhead.

Within the Product Session mount, `POST api/media/import?name=...` carries one raw browser `File` body. The adapter
streams it to an invocation-local temporary file, calls the Node Project Media Service's adoption Action with bounded
container-index inspection, then
removes the temporary file. Multiple selected files are separate sequential requests. The route returns the refreshed
Media identity in its receipt and invalidates the Media projection. Media identity remains the resulting
project-relative Media Asset manifest path. This transport does not place the accepted Media into the NLE document.

Studio acquires an explicit backend autosave lease. All Sessions sharing a document share one coalescing writer.
The default scheduling delay is 200 ms, configurable through the Product open options; direct callers may select
manual saving. Pending edits are merged, and edits arriving during a write trigger another snapshot write without
blocking the edit queue. Draft replacements never schedule a save. The Node adapter serializes writes and reloads,
compares the file with the last accepted bytes, syncs a temporary file, then atomically replaces the document.
Only the captured history state is acknowledged. A newer edit remains dirty after an older save completes.

Saving, pending and failed persistence are explicit status projections. A failed writer stops automatic retries;
the workspace offers retry for I/O errors and explicit reload for external-file conflicts. A conflict retains the
open edit; accepting the file version discards unsaved edits and clears undo history. Closing an autosaving Session
flushes its accepted edits before releasing the owner lease; failure keeps the Session open. This is asynchronous
SVML saving, not a crash-recovery journal: a process crash can lose edits since the last successful save.
The title bar shows the latest write time of the accepted SVML file. The Node
document adapter tracks the timestamp alongside the accepted bytes. Studio projects it on open and updates it
after saves and reloads. A save conflict has a separate notice with an action to reopen the conflict dialog.

The `operate` union also accepts Media, Component, Adjust, Transition and nested Composition materialization and
audio detachment. A placement carries an active Composition, expected revisions, an exact time and an optional explicit
Track. Studio resolves the Media reference or selected package offering, computes exact time, generates identities
and submits Track creation and materialization in one guarded Project transaction. Media follows the selected
interpretation's timed duration unless the caller chooses a duration. Constant assets default to five seconds on the
SVML edit frame grid. Media placement also accepts a Picture layout and an Audio inclusion choice. Component and Adjust
durations default to their offering. Automatic placement selects an unlocked Track with the required medium and role. Presents use a free lane, and timed Adjusts use a Track with their
offering's role at the end of their medium's authored order. The offering supplies initial parameters. The placed
Item displays the symbol's title. Moves and copies keep each Item's originating Track role and medium. Text, subtitle, filter, adjustment and
effect rows use the same compact height.

Media, Component and Composition placement can include `insertTracks` with an explicit destination Track in that
scope. The playhead must fall at a boundary or in empty space on each selected Track. The planner moves Items
starting at or after the playhead by the inserted duration, checks their Group, Transition and Matte members,
and places the new Present in the same transaction.

The Timeline observation publishes each eligible trim handle's admissible exact time range. The Studio planner
uses the resolved Media Catalog, Composition duration or package source-time declaration, together with the current
source and Process mappings. An ordinary trim can extend as far as the first occupied time on the same Track.
Items reserve disjoint windows within a Track. Selecting an Item exposes a Roll handle on each edge shared with
a Transition. Roll trims both endpoints and carries the Transition window along with the cut. The Host projects
the legal exact time range using both source bounds,
remaining Item durations, neighbouring Transition windows and Matte coverage. Trim and roll handles clamp to
their projected ranges while dragging. Transition duration handles use the same drag lifecycle and clamp to the
window available around the fixed cut. The `timeline-cuts` observation takes the selection and playhead at an
expected Project revision. It returns the Items whose windows strictly contain that time and the availability
of splitting or shortening the entire set. Each trim batch validates the resulting windows together, so both
ends of a Matte can shorten in one edit while preserving coverage. Trim keeps Group membership. Splitting
requires writable Items, keeps Matte sources intact, and can reach the outer edge of a Transition window.
Both fragments of Matte content reference the original source.
The fragment retaining the common cut keeps its Transition, and both pieces inherit the original Item's Group.
Each successful cut batch has one undo step.

`timeline.slip` moves a timed Media or Composition source window while preserving placement and Process Control
time. `timeline.roll` moves one direct cut on one Track by trimming both endpoints. `timeline.ripple-trim` edits
an Item's end edge and displaces subsequent Items in the selected Track scope by the exact duration change.
Roll and ripple trim check the affected edge windows together with the transaction's other changes.

`timeline.retime` sets a rational source rate on a timed Media or Composition Present with a single affine source
window. It keeps the source interval and the Item's left edge, then derives the new exact duration from the source
span and speed. Studio requires a positive resulting duration. A Present carrying Audio
supports positive rates. A Picture-only Present also supports reverse, which selects the other edge of the same
source interval. Explicit Process timing remains authored in local time and evaluation follows the new visible
window. Edge-aligned Processes resolve against the edited edges. Group membership and neighbouring Item positions
are preserved. The completed edit must satisfy Track windows, Transitions, and Matte coverage.

`timeline.speed-curve` accepts ordered Source positions and positive rational speeds for a timed Media or Composition Present.
The first and last points retain the current Source edges. Each segment interpolates
speed linearly in Item time and integrates to an exact Source position curve. Equal endpoint speeds use a linear
Source mapping. Different speeds use the existing cubic piece. The Project stores the mapping and its duration.
The Timeline projects source anchors and endpoint speeds from continuous forward mappings in this editable family.
Adding a point samples the mapping at the playhead and subdivides it at the current speed. The Inspector drags
the point vertically to change its speed and drags an interior point horizontally to change its source position.
Both speed controls check a draft through the same revisioned planner used for the commit. The Inspector
shows the resulting duration or the exact violation before applying the draft. A Composition split or inward trim
retains the authored curve and changes the read window. The Inspector projects the retained anchors and visible edge
values. Outward trim first reveals the existing map and extends an edge piece when readable child time is available.
Derived coordinates use exact values when representable and the nearest picosecond otherwise. The edit uses the same
Item retime command and relation validation as constant speed. Picture execution evaluates the mapping and projects the
result to the selected video's clock when a sample exceeds the wire representation. Timeline thumbnails project
those sample positions to their preview clock. The Media and Composition Item waveforms read source peaks over each display
column's mapped Source interval. Programme playback and delivery evaluate Audio on their output PCM clock.

`media.freeze` samples a forward Media Picture at the playhead and inserts a Picture-only Media Frame on its `picture`
role Track. The selected Item must be enabled, outside a Group and free of active Picture Processes. An Item that
supplies a Matte stays intact.
It uses the original Media and layout with a zero-rate source mapping. Its default length is three seconds rounded to
the edit-frame grid. At an interior time, the edit splits the source and keeps the left piece fixed. At the Item start,
the whole Item follows the hold. The right piece and the same-Track suffix move later by the hold length.
The planner resolves the moving set in the state after the planned split. It expands the same-Track suffix
through Group, Transition and Matte links. When the selected Item is Matte content, its fragments and Media Frame
reference the original stationary Matte source. The insertion requires coverage for all resulting Items and rejects
a suffix that would also move that source. The edit preserves the fixed same-Track prefix and respects Track locks,
disjoint windows. For a single selected Media Picture, Studio projects availability for the
default hold length through `timeline-cuts`. A blocked insertion returns the planner's diagnostic for the menu.
The Inspector shows the referenced asset and source sample time. A Media Frame uses ordinary Picture move, trim and
split, holding the same sample throughout. Split, displacement and insertion of a new hold commit together
and share one undo step.

Process materialization addresses an existing Present in the active Composition. The selected offering declares its
signal, Operator and closed initial parameters. The Styles and Animations browsers apply their corresponding
recipes to selected compatible Presents. The `process.materialize` operation also accepts general effect offerings.
Studio adds the enabled
Process at the end of its signal chain or before an explicitly addressed Process. An offering may specify an
edge-aligned Control interval. Otherwise the initial Control relation is the Present's full local interval. In
Studio the Inspector opens for one selected Item and reads its authored Process chains. Picture and Audio
effect sections appear when the corresponding chain has entries. Disabled entries remain listed with their
enable state. A presentation may name the instance and omit timing controls for a time-invariant treatment.
The Inspector edits Control alignment and edge duration through `process.timing`. Enable,
move and remove address a specific Process on a specific signal and use the same guarded Project edit path
as parameter edits.

A Component offering supplies initial parameters for placement. Parameters and initial Media inputs are
accepted in the transaction that creates the occurrence.

Transition materialization takes two selected Present Items or a frame and an explicit Picture Track. The Timeline
projects eligible direct cuts for catalog drops. The catalog can also apply a Transition to a selected pair or to
one eligible cut at the playhead. Dropping on an existing Transition band replaces that relation. Creation uses
the offering's preferred duration up to the available time around the cut. The duration is stored in the
relation and projected in edit frames. Creation, resizing, replacement and removal edit the Transition relation.
Its Timeline label comes from the installed Operator's presentation. The Inspector uses the page title
“Transition” and places package parameters in the effect's named section.
The existing endpoints and related Tracks participate in edit guard checks.
Directional selection extends its explicitly selected Items through Group, Transition and Matte links.

Audio detach splits a dual-signal Media Present into Picture and Audio occurrences with the same asset and time mapping.
The Audio Processes move with the new Audio occurrence. Studio creates a dedicated Audio Track immediately below the
original Picture Track and inherits its Audio switch. A caller can explicitly select a destination Audio Track.
Track creation and detachment commit in one guarded transaction. Undo restores the original occurrence.

`observe({ kind: "component-inputs", item })` projects the package-declared slots, their constraints, current
Project Media identities and session editability. The Inspector offers compatible available assets. The
`component-media.bind` and `component-media.unbind` operations validate the current declaration and route one
occurrence edit through the guarded Surface. Component materialization accepts optional Media seeds keyed by slot.
All supplied seeds are validated against accepted Project Media before the single creation transaction.

## Package

`@hypit/nle-studio` is an independent release because it has a browser artifact, Product Provider and product lifecycle
distinct from headless `@hypit/nle`. It depends on public ProjectHost, NLE owner and Surface contracts. The Project
Media Service comes from the ProjectHost; preview and delivery remain explicit Executor dependencies whose platform
implementations are selected by the application distribution.


## Timeline positioning policy

The browser owns two independent preferences: magnetic snapping and the frame grid. The frame grid defaults
on and is remembered in local browser storage. Neither preference changes SVML or output sampling. With the
grid on, pointer positions (or move deltas) are quantized to the edit rate. With it off, ordinary pointer
positions use microsecond precision; existing exact frame positions and authored snap targets retain their
rational values. A magnetic target takes precedence over the grid. Alt temporarily bypasses magnetic snapping.
Move applies one exact delta to the whole selection, preserving its internal spacing and source maps.
Trim, roll, split, placement and paste carry exact positions to the Product backend; transition resize carries
an exact duration. Commands do not quantize again. Positive durations may be shorter than one edit frame.
The backend projects connected legal trim ranges independently of the frame grid, preserving exact authored
limits and searching source-limited bounds to pointer precision. It validates every final edit normally.
The playhead, undo positions and per-Composition browser position memory retain exact time. The playhead can occupy a fractional frame. Paused picture preview samples the containing edit frame, with
the exclusive programme end displaying the last frame. Preview acknowledgements do not reposition the playhead.
Explicit frame-step commands move to the next or previous frame boundary. Playback uses the discrete programme
frame clock. Filmstrip and waveform trim previews use the same exact candidate positions as the edit.

Known preview pipeline bottlenecks, draft/programme lifecycle races, hardcoded UI/role assumptions and Studio
authoring gaps are tracked in [NLE and SVML architecture review](nle-architecture-review.md).
