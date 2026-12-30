# `@hypit/color-fine`

Bundled official baseline color-grading filter package running on `@hypit/picture-program`'s native single-pass GPU `rgbTransfer` + hardware trilinear 3D LUT pipeline.

- **Offerings (`./hypit`)**: `grade` (`adjust` + `process`, 8 collapsible grading sections: light including linear-light piecewise C¹ soft-shoulder highlight `rolloff`, color, detail, `.cube` LUT via `p.asset`, HSL, curves, selective curves, color wheels).
- **Exports**: `./hypit`.
- **Cards (`pack/`)**: `display.json` and `media/` hold the card texts and previews shown in the editor's left panel. `pnpm build` writes `contents.json` with the category of each card. Hypit places all three at the root of the installed Pack.

Use `hypit component inspect '@hypit.color/color-fine#grade' --compact --json` to see both adjustment-layer
and picture-item placement options. Omit `--compact` for `offering.parameterSchema`. It describes
the grade group, number bounds, wheel channels, HSL rows, curve point limits and the LUT slot.
Binding a grade record supplies the entire group, even if the record stores only exposure.

[Animation declarations](src/parameters.ts) supply the numeric
limits and asset requirements used during editing and rendering. Exposure accepts −4 through 4.
The `lut.amount` animation uses 0 through 1 and requires a LUT in the `lut` asset slot.
The Inspector displays this value as a percentage. A batch may bind the LUT and set its animation
in either order. Removing the binding requires removing the dependent animation in the same edit.
