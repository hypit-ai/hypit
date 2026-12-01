# Jensen ranking

Current Hypit Project for the 58.208333-second, 720×1280, 24 fps Jensen ranking edit. `film.svml` is the accepted
NLE Project. Project packages supply the ranking, title, flash, caption and effect implementations. Delivery produces
`deliveries/ranking-jensen.mp4`; the resulting resource may subsequently be accepted by the Project Media Service.

The local `media/` collection and deliveries are working data and are not committed.

## Import this cut from TSX

After building the repository packages, run these commands from this example directory:

```sh
pnpm install
pnpm import:composition
HYPIT_DELIVERY_NAME=ranking-jensen-from-source.mp4 node deliver.mjs film.from-source.svml
```

`<HOST>` starts a speaker turn in [`documents/jensen.script`](documents/jensen.script) and applies
through that take until a new speaker turn. `||` explicitly closes a caption cue. Newlines format
the source, and a speaker change or take close also ends the current cue. The cue keeps its speaker
for the TSX to use when choosing a style. `@{ranked}tier. … @{/ranked~}` names the window from the word `tier`
to the end of the take. `@{broll-01-1!}Forty` names a single word start for B-roll. [`documents/transcripts/`](documents/transcripts) holds the
accepted word times for the selected takes, measured on their Media clocks.

The importer resolves explicit accepted Media references through Project Media and reads the script and aligned
transcripts. It compiles and evaluates [`authors/main.tsx`](authors/main.tsx) in memory. The source selects exact
A-roll, music and loop windows with `selectMediaSourceWindow`. `bindScriptTiming` gives the A-roll both named
word boundaries and timed cues. The tier board consumes its named range, sound and flash share its start, and
B-roll consumes named points. All are projected through their A-roll placements. `@hypit/caption-fine/authoring`
supplies `captionItemFromScriptCue` to turn the
timed cues into editable subtitle Items with cue-local word times. The project chooses styling and visible ranges.

The import creates `film.from-source.svml`. To choose another new file inside the Project, run
`pnpm import:composition --to film.review.svml`. Open that file in Studio as an editable NLE Project.

### Studio observation project

Open `film.svml` for integrated Studio walkthroughs. The main timeline has a **B-roll 04 · 布局轨迹** item
from 9 to 11.5 seconds. It reads [a 24-sample-per-second Layout Source](layouts/broll-04.layout.json) and moves the
LinkedIn B-roll frame slightly up and back. Select the Layout item to inspect its source and follower.

| In Studio | What to inspect |
| --- | --- |
| Animations | The Fade In and Fade Out cards use the same `fade` Operator with different values and edge timing. Both have a package poster and a short silent preview on hover. |
| A-roll + BGM compound | The outer Picture clip exposes layout, its supported speed controls and the child mix. Enter the clip to inspect the child timeline. |
| B-roll 09 or B-roll 11 compound | Open the child timeline and select its Crossfade. The Timeline handles resize its window, and the Inspector edits easing. |
| Any main caption | The Caption page shows its own text and source timing with the shared `主字幕` style. The List page seeks to any subtitle on the active timeline. |
| Ranking | The ordered foldout rows use the shared Media picker and exact-time fields for entry and exit. |
| Basic adjustment | The same Item exposes Overall, HSL, Curves and Wheels. The Overall page has the project LUT path and strength. |

### Prepare a replacement transcript

Transcribe the selected take separately and retrieve its raw transcript. Use the script's words to align it
before the next import. For example, with a 12-second audio input:

```sh
node script-words.mjs trump | hypit transcript align raw.transcript.json \
  --words - --end 12 --to trump.aligned.json --json
```

Review the timing and explicitly select the prepared document for that take in `documents/transcripts/`.
The transcript supplied to the importer uses media-local seconds. Preparation applies any audio-excerpt
offset when establishing that clock. A script edit that changes the word list requires a corresponding
aligned transcript. Moving a Moment, moving a cue boundary or changing only the display side of a Dual can reuse
the prepared transcript. See the [Script syntax](../../packages/script/README.md) for Dual text and named ranges.

The ranking title is an `@hypit/text-fine#fine` Item with two editable text runs and an explicit line break.
Its Picture layout contains the measured paragraph at the top of the canvas. The color panel below it is a separate
rectangle Item in the Shape track.
The title and the captions' shared `主字幕` style declare ordered `typography.fonts` stacks. They reference the
project's installed Montserrat alongside system fonts. Select any caption to edit the shared style, or use
「新建样式」 to copy the current style and bind the selected caption to the new record.

Run `node deliver.mjs` after accepting the 41 referenced Media Assets. The script opens the current ProjectHost,
compiles the accepted `film.svml` snapshot to Picture and Audio programs, submits a Delivery Action to the local HTML
Video Executor and observes it to completion.

The selected `@hypit/picture-effects` package offers **圆角**, **描边**, **阴影** and **不透明度** in Styles.
Each is an independent Process, with its own controls, enable state and position in the processing chain.
Animations offers fade, slide, scale and wipe, with entrance and exit presets. Their Inspector controls expose
the start and end values and easing. NLE owns alignment and duration. On `zero-updates`, **缩放入场** is aligned to
the start for 1/4 second and **淡出** to the end for 1/6 second, reaching zero opacity in 1/8 second.
B-roll uses separate shadow, scale, slide and fade Processes. A card that starts part-way through a previously
trimmed animation holds its exact control mapping. The title background has its own border Process.

Fine Caption cues can be trimmed and split in Studio. Their timed segments stay in the original cue's source clock,
while each visible Item has its own entrance and exit. The left edge can extend to cue time zero. The right edge
can extend past the final timed segment, leaving the caption visible until the Item's exit.

Tier board entries also keep their windows in the board's source clock. Moving the board moves all of its internal
reveals with it. Trimming or splitting preserves when entries appear within that source, and extending the board
past its last reveal keeps the settled ranking visible. A split reveal flash continues its existing pulse at the cut.
The flash stores attack, hold and decay as exact source durations. Studio shows them in frames at the editing rate.

Caption text parts preserve literal spacing and line breaks. Visible text parts can share one segment identity across
several words. The separate timing map associates each timed segment with an exact source interval. Playback orders
those intervals by source start time. Karaoke paint, wipe and highlight bounds use visible text geometry.
In `current` mode a later start takes over the highlight, underline and active box. The current emphasis ends
when that unit ends or the next one starts, whichever comes first. Units on the same source frame hand off
according to exact start time, with later display order taking precedence when their starts are equal. `trail`
accumulates units as they start. Each timed segment has a strictly positive duration.

Studio's Effects bin offers Transform and Picture adjustments for a selected Picture Present, and Gain for a selected Audio
Present. The Inspector enables, reorders and removes occurrences of these effects. Gain exposes its constant value
or the values of existing linear envelope points. Preview and Delivery consume the edited Process chain.

The Filters bin offers 淡暖胶片, a mild warm film look with slightly brighter midtones, more contrast and lower
saturation. The cut uses the look as one full-length Adjust above the A-roll, ranking board and B-roll. Titles,
captions and reveal flashes are composited above the filter. The Inspector exposes a single strength slider from neutral
to the full look. The same operator can be attached to an individual Picture Item.

The Adjustments bin offers **新建调节** from neutral values and **柔和明暗** as an editable preset. A neutral **基础调节**
Item spans the opening five seconds. Select it for light and colour controls, HSL, curves, wheels and picture detail.
The Inspector offers sliders, colour selections, editable curve graphs and wheels. In the same Item, enter `looks/warm-highlights.cube`
in the LUT field and edit its strength. To use another SDR 3D LUT, copy its
`.cube` file into the project and enter its project-relative path. Place the adjustment below any captions or graphics
that should keep their original colors. Both offerings come from `@hypit/picture-adjustments`.

The spy B-roll at about 12.74 seconds uses a Picture Matte. Its source is an ordinary Picture Item named
椭圆遮罩 on the neighboring track. The project package draws the ellipse. NLE uses the resulting alpha to reveal the
spy image. Moving or resizing the ellipse Item changes where the spy image appears in the programme preview.

`@hypit/caption-fine` projects a table of segments and typography controls. Each segment contains literal text and
may declare a positive source-time interval for emphasis. The order and spacing of the text follow the authored
strings. An optional words-per-line limit inserts line breaks at the authored spacing. The browser measures the
resulting paragraph as the intrinsic source picture, and the Item's spatial layout places it in the Composition.
Studio can append, reorder and remove segments. Typography edits write to the selected caption or its referenced
Project style record.
The ranking package owns the design of the S–D tiers and exposes one ordered list of entries. Each expandable row
edits its still-Picture binding, tier, entrance and optional exit. The exact timing is local to the component
source. List order places pictures within each tier. Add and reorder entries in the Inspector. Removing an entry also
removes its binding from the occurrence. Draft entries without a picture stay out of the rendered board. The starter's
first row accepts the `subject.first` Media seed when materialized through the Product Session.

Local delivery resolves `ffmpeg` and `ffprobe` from the Host `PATH`. Set `HYPIT_FFMPEG_PATH` and
`HYPIT_FFPROBE_PATH` to select explicit executables; `HYPIT_ELECTRON_PATH` selects Electron instead of Chromium.
