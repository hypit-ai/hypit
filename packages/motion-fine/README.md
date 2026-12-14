# `@hypit/motion-fine`

Bundled official baseline GPU spatial-appearance, layer-masking, temporal-motion, visual effect, and Picture transition package (lowering high-frequency primitives directly to WebGPU kernel IR nodes and custom effects to WGSL).

- **Offerings (`./hypit`)**:
  - `style` (`process`): `rounding`, `border`, `shadow`, `mask` (vector `path-mask`), `media-matte` (`p.picture()` alpha/luma matte consuming any `<signal>`, `<media>`, or `<composition>`);
  - `animation` (`process`): `wipe`, `perspective-flight`;
  - `effect` (`adjust`): `blur`, `chromatic`, `pixelate`;
  - `transition`: `dissolve`, `wipe`.
- **Exports**: `./hypit`.
- **Authority**: `design/authoring.md`, `design/picture-and-render.md`, and `src/` modules.
