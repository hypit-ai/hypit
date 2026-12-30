# `@hypit/picture-elements`

Bundled official baseline Picture components for brand stickers and parametric vector shapes.

- **Offerings (`./hypit`)**: `hypit-logo` (`timeline: "stamp"`, `mark`/`lockup`) and `shape` (`timeline: "stamp"`, `rectangle`/`circle`/`triangle`/`star`/`capsule`/`path` with `p.path` Bezier morphing, `Trim Paths`, and `Repeater`).
- **Exports**: `./hypit`.
- **Cards (`pack/`)**: `display.json` and `media/` hold the card texts and previews shown in the editor's left panel. `pnpm build` writes `contents.json` with the category of each card. Hypit places all three at the root of the installed Pack.
