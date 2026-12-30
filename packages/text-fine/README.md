# `@hypit/text-fine`

Bundled official baseline typography and timed caption package sharing one layout, paint, backdrop, GPU sprite-atlas, and font-resolution core.

- **Offerings (`./hypit`)**: `fine` (`timeline: "text"`, paragraph/flow/point/path placement + kinetic sequences) and `caption` (`timeline: "text"`, word/segment-timed highlighted captions with shared `<parameter-record>` styles, optional per-word `attributeFaces` typography overrides, and 1:1 `fontSizePx` safe-frame layout where `fit="contain"` shrinks only on overflow).
- **Exports**: `./hypit` (package entry).
- **Cards (`pack/`)**: `display.json` and `media/` hold the card texts and previews shown in the editor's left panel. `pnpm build` writes `contents.json` with the category of each card. Hypit places all three at the root of the installed Pack.
- **Types**: [src/types.ts](src/types.ts).
