# Fine Text & Captions

`@hypit/text-fine` is a bundled official baseline package supplying two Picture components:

- **`@hypit/text-fine#fine`** (`role: "text"`): rich typographic text with paragraph/flow/point/path placement, fills, strokes, glows, shadows, backdrops, and optional kinetic sequences.
- **`@hypit/text-fine#caption`** (`role: "subtitle"`): word/segment-timed highlighted captions sharing the same layout, paint, backdrop, and font stack engine, with a structured segment timing table in Studio's Inspector, 4 curated style presets (`caption-outline`, `caption-pill`, `caption-pop`, `caption-wipe`), and a multilingual TSX/Agent planner (`@hypit/text-fine/authoring`).

The default `fine` `placement: { kind: "paragraph", align: "center" }` preserves authored line breaks, aligns each line
within the width of the longest line and takes its height from the laid-out lines. The renderer measures this
transparent Picture with the resolved fonts before NLE applies the Item’s Picture layout. Moving or scaling the
Item acts on the measured Picture. A solid backdrop tied to the Composition belongs to a separate Picture Item.

The component parameters contain a rich text tree of stable text runs, groups and explicit line breaks, plus default
typography and ordered paints. Runs and groups can override styling. The Component's `readText` projects the tree as
plain text for the Timeline. Its single root inspector form starts with a multiline Body field that edits the tree,
preserving existing runs and styles outside the edited ranges. Typography and paint controls share that form.
Studio adds its Spatial section with layout fields and a folding Crop group. Typography exposes local typesetting size,
integer weight and alignment, plus independent controls for bold, italic, underline and strikethrough. Letter spacing,
word spacing and line height share an initially collapsed Spacing group.
Bold updates the weight field to 700 or 400. Appearance exposes color and opacity for a solid fill. Outline, outer glow,
offset shadow and long shadow controls start collapsed and share the same color and opacity rows. A long shadow
extends the letter silhouette along a direction set independently of its distance.
The collapsed Backdrop group edits an optional `backdrop` with a hex background color, horizontal and vertical
outsets and corner radius. It surrounds the laid-out paragraph or point text. Explicit flow and path placements
use their authored source rectangle. The backdrop paints outside that reference without changing its measured size.
Stroke width, glow blur, shadow blur and spread use bounded editor controls. Their visual parameters remain
available to authored text programs at their original precision and range.

`typography.fonts` lists font sources in fallback order. Use an installed Fontsource package, a project-relative
font file, or a system family. For example, `["@fontsource-variable/montserrat", "sans-serif"]` selects the project's
installed Montserrat with a system sans-serif fallback. The Font picker selects a primary source and opens Font Order
to replace, append, reorder or remove sources. Imported font files become choices in the same picker.
[Font source formats](../nle/README.md)

- `flow` sets its own `size` and supports padding, alignment, wrapping, columns and overflow within that extent.
- `point` places a text block at a local point with horizontal and vertical anchors in an explicit `size`.
- `path` lays runs along authored line and Bézier commands in an explicit `size`. Its start margin can be animated.

Static text is constant across the Item window. Authors can add sequences that animate runs, words or graphemes.
Sequences and path keyframes use the source frame rate declared by `motionRate`, with the Item’s source-time map
selecting the position to play. Trimming and splitting preserve the visible source positions.

### Captions: explicit line breaks & multilingual authoring (`@hypit/text-fine/authoring`)

`@hypit/text-fine#caption` renders strictly from authored text and explicit `\n` line breaks inside its intrinsic measured
bounds, leaving placement, maximum width, and height scaling to NLE `picture.layout` (`fit: "contain"` centered on the
bottom baseline). Multi-run segments sweep `karaoke.wipe` continuously across run widths, keep intra-segment spaces
underlined under `activeUnderline`, and share a per-line geometric `transform-origin` under `activeResponse`.

`@hypit/text-fine/authoring` exports:
- `planCaptionCues(tokens, options)`: converts multilingual timed tokens (seconds or exact rationals) into explicit Cues using
  East Asian visual column width, pause/punctuation boundaries, CJK opening/closing punctuation kinsoku, and unbreakable
  clusters for space-delimited words and Korean *eojeols* split into zero-separator sub-tokens.
- `captionItemsFromCues` / `captionItemsFromTokens`: materializes planned Cues into a shared `NleParameterRecord` (`style`)
  and linked `NleComponentItem[]` with either `heightMode: "fixed"` (constant max-width/height box) or `"per-line"`.
- `captionStylePresets`: `cleanOutline`, `pillBar`, `wordPop`, and `karaokeWipe`.

The [parameter types](src/types.ts) define the placement and animation values.
