# `@hypit/motion-fine`

Bundled official baseline GPU spatial-appearance, layer-masking, temporal-motion, visual effect, and Picture transition package (lowering high-frequency primitives directly to WebGPU kernel IR nodes and custom effects to WGSL).

- **Offerings (`./hypit`)**:
  - `style` (`process`): `rounding`, `border`, `shadow`, `mask` (vector `path-mask`), `media-matte` (`p.picture()` alpha/luma matte consuming any `<signal>`, `<media>`, or `<composition>`);
  - `animation` (`process`): `wipe`, `perspective-flight`;
  - `effect` (`item` + `adjust`): `blur`, `chromatic`, `pixelate`, `echo`;
  - `reconstruction`: `nearest`, `frame-blend`;
  - `transition`: `dissolve`, `wipe`.
- **Exports**: `./hypit`.
- **Cards (`pack/`)**: `display.json` and `media/` hold the card texts and previews shown in the editor's left panel. `pnpm build` writes `contents.json` with the category of each card. Hypit places all three at the root of the installed Pack.
