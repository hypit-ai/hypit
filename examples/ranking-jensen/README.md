# Jensen ranking

Current Hypit Project for the 58.208333-second, 720×1280, 24 fps Jensen ranking edit. `timeline.svml` is the accepted
NLE Project. Project packages supply the ranking, title, flash, caption and effect implementations. Delivery produces
`deliveries/ranking-jensen.mp4`; the resulting resource may subsequently be accepted by the Project Media Service.

The repository includes the edit, its authoring source and the project packages. Playback and delivery require the
41 accepted assets in the local `media/` collection, which is kept outside Git along with deliveries.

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

### Follow the ranking board from source to export

1. [package.json](package.json) links the local `@hypit-example/ranking-football-components` workspace package.
   [hypit.project.json](hypit.project.json) activates it and selects its `tier-board` and `reveal-flash` offerings.
2. [The package entry point](packages/ranking-football-components/hypit.js) registers the board's definition,
   creation recipe, form, edit reducer and renderer. [The implementation](packages/ranking-football-components/tier-board.js)
   defines the ordered entries, exact entrance and exit durations and `subject.<id>` Media slots.
3. [authors/main.tsx](authors/main.tsx) places the board with an explicit time window, parameters and Media bindings.
   [import-composition.mjs](import-composition.mjs) resolves the inputs and materializes a new edit.
4. The working [timeline.svml](timeline.svml) records the board as a Component Present on a Picture track, with its
   implementation reference, instance values, source time and layout. Changing a row's Media in Studio updates
   the corresponding binding in that file.
5. Studio resolves the package for thumbnails and preview. [deliver.mjs](deliver.mjs) opens the working edit through
   the ProjectHost and submits a Delivery Action with the compiled Picture and Audio programs.

### Studio observation project

Open `timeline.svml` for integrated Studio walkthroughs. Picture Items store their static frames inline;
entry and exit animations use their ordered Picture Processes.

| In Studio | What to inspect |
| --- | --- |
| Animations | The Fade In and Fade Out cards use the same `fade` Operator with different values and edge timing. Both have a package poster and a short silent preview on hover. |
| A-roll + BGM compound | The outer Picture clip exposes layout, its supported speed controls and the child mix. Enter the clip to inspect the child timeline. |
| B-roll 09 or B-roll 11 compound | Open the child timeline and select its Crossfade. The Timeline handles resize its window, and the Inspector edits easing. |
| Any main caption | The Caption page shows its own text and source timing with the shared `主字幕` style. The List page seeks to any subtitle on the active timeline. |
| Ranking | The ordered foldout rows use the shared Media picker and exact-time fields for entry and exit. |
| Basic adjustment | The opening adjustment exposes Overall, HSL, Curves and Wheels. The showcase timeline has a second adjustment with a LUT already applied. |

### Studio catalog coverage

Open `timeline.svml`. Use the main timeline and the six-second **栏目示例 · 特效与素材** timeline to inspect all
twelve Studio categories.

| Studio category | Where to see it |
| --- | --- |
| 素材 | Images, video and audio in the Media bin. The showcase has a video clip, background music and a source-frame hold. |
| 组件 | Tier board on the main timeline, with ordered rows and Media bindings. The bin also has the flag component. |
| 文本 | Ranking title on the main timeline. |
| 字幕 | Main captions with timed segments and the named style `主字幕`. |
| 贴纸 | A component sticker on the main timeline and an image-backed sticker in the showcase. |
| 形状 | Rectangle behind the title and ellipse used as the spy image's Matte source. |
| 样式 | **边缘** includes rounding and border. **外观** includes shadow and opacity. The title, B-roll and showcase sticker demonstrate all four. |
| 动画 | **入场** and **出场** offer fade, slide, scale and wipe. Select the showcase sticker to see wipe at both edges. |
| 转场 | **叠化** in the B-roll 09 and B-roll 11 child timelines. |
| 滤镜 | Warm Film above the main edit and the same look attached to the showcase video clip. |
| 调节 | Basic adjustment in the main opening and a 65% [project LUT](looks/warm-highlights.cube) from 3 to 5 seconds in the showcase. |
| 特效 | Reveal flash in the main edit. The showcase contains Picture Adjusts, Picture and Audio Processes, and a Bus Process. |

The Effects bin demonstrates three ways an effect can enter an edit.

| Placement | Example |
| --- | --- |
| Component Present | The reveal flash produces its own picture on a track in the main timeline. |
| Adjust | In the showcase, the **画面特效** track inverts the picture from 2 to 3 seconds. Audio has no Adjust; the showcase's **主输出** Bus applies Gain to the mix from 1 to 3 seconds. |
| Process | In the showcase, select the video for Picture adjustments, or the music for Gain. Their values accept a constant or an NLE animated track, the keyframe form NLE layout animation uses. Each acts on the selected clip and appears in its Inspector. |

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
compiles the accepted `timeline.svml` snapshot to Picture and Audio programs, submits a Delivery Action to the local HTML
Video Executor and observes it to completion.

The selected `@hypit/picture-effects` package offers **圆角**, **描边** and **阴影** in Styles. Opacity, position, size and
rotation are NLE Picture properties with their own keyframes, so no Process repeats them.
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

The Inspector enables, reorders and removes attached effects. Gain exposes its constant value or the values of
existing linear envelope points. Preview and Delivery consume the edited Process chain.

The Filters bin offers 淡暖胶片, a mild warm film look with slightly brighter midtones, more contrast and lower
saturation. The cut uses the look as one full-length Adjust above the A-roll, ranking board and B-roll. Titles,
captions and reveal flashes are composited above the filter. The Inspector exposes a single strength slider from neutral
to the full look. The same operator can be attached to an individual Picture Item.

Grading is part of NLE. The Adjustments bin always offers **调节** with neutral values, and the project's
`@hypit/picture-effects` adds **柔和明暗**, a look made of grade values. **基础调节** spans the opening five seconds
and lifts the shadows, midtones and highlights through the colour wheels. Select it for light and colour controls,
HSL, curves, wheels and picture detail. Every Picture clip has the same controls on its **调节** tab, applied before the
clip's own Processes; dropping a look onto a clip grades that clip. The showcase's LUT adjustment uses
`looks/warm-highlights.cube` and exposes its strength. To use another SDR 3D LUT, copy its `.cube` file into the project
and enter its project-relative path. Place the adjustment below any captions or graphics that should keep their
original colors.

The spy B-roll at about 12.74 seconds uses a Picture Matte. Its source is an ordinary Picture Item named
椭圆遮罩 on the neighboring track. The project package draws the ellipse. NLE uses the resulting alpha to reveal the
spy image. Moving or resizing the ellipse Item changes where the spy image appears in the programme preview.

`@hypit/caption-fine` projects a table of segments and typography controls. Each segment contains literal text and
may declare a positive source-time interval for emphasis. The order and spacing of the text follow the authored
strings. An optional words-per-line limit inserts line breaks at the authored spacing. The browser measures the
resulting paragraph as the intrinsic source picture, and the Item's spatial layout places it in the Composition.
Studio can append, reorder and remove segments. Typography edits write to the selected caption or its referenced
Project style record. Its `motionRate` explicitly defines the source animation frame rate used by style durations;
output frame rate and Item boundaries do not drive caption behavior. Trail boxes end at the last authored segment end.
The ranking package owns the design of the S–D tiers and exposes one ordered list of entries. Each expandable row
edits its still-Picture binding, tier, entrance and optional exit. The exact timing is local to the component
source. List order places pictures within each tier. Add and reorder entries in the Inspector. Removing an entry also
removes its binding from the occurrence. Draft entries without a picture stay out of the rendered board. The starter's
first row accepts the `subject.first` Media seed when materialized through the Product Session.

Local delivery resolves `ffmpeg` and `ffprobe` from the Host `PATH`. Set `HYPIT_FFMPEG_PATH` and
`HYPIT_FFPROBE_PATH` to select explicit executables; `HYPIT_ELECTRON_PATH` selects Electron instead of Chromium.

## Motion and perspective

Open the editable `process-showcase.svml` to view a five-second example with ordinary installed components:

```sh
hypit nle open process-showcase.svml --project examples/ranking-jensen
```

The Picture Effects catalog includes **运动轨迹** (`motion-path`) and **透视飞入** (`perspective-flight`).
The path stores a start point and inline cubic segments with increasing end fractions, two control points,
an endpoint and easing; the final fraction is 1. Fractions address the explicit Process Control duration.
Optional tangent orientation rotates about the reference-frame center. The Inspector exposes the authored
segment coordinates; additional segments can be authored in the closed parameters without a separate timeline.

Perspective flight interpolates two poses containing X/Y/Z offsets, X/Y/Z rotations and uniform scale,
with an explicit perspective distance, normalized origin and easing. It transforms one flat input picture;
text remains an ordinary text component. Keep the finite input support in front of the perspective near plane.

The showcase combines border, rounding, shadow, motion and RGB grading in declared order. Static occurrence
layouts remain editable. Parameters, paths and timing save in SVML; output matrices and buffer extents do not.
