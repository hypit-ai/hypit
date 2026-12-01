# @hypit/picture-elements

Selectable Picture components for stickers and basic shapes. Select offerings in `hypit.project.json` after installing the package.

```json
{ "name": "@hypit/picture-elements", "catalog": ["arrow", "star", "rectangle", "circle"] }
```

An offering adds a five-second Picture Present. Its frame is centred and sized relative to the Composition's short edge.
New shapes start with a square frame and fill fit. Ordinary NLE layout and crop controls place and size the result.
The `sticker` symbol takes `{ element, color }` and exposes its color.

The `shape` symbol draws a solid fill in a fixed 100-by-100 source space. The Shape section exposes the geometry,
fill color and fill opacity. The following parameters make a semitransparent circle.

```json
{
  "kind": "circle",
  "fill": { "color": "#ffffff", "opacity": 0.5 }
}
```

- The shape is a `rectangle` by default. With fill fit, placing a `circle` in a nonsquare frame makes an ellipse.
- Fill defaults to opaque white and accepts a six-digit sRGB `color` and `opacity` from 0 to 1.
  The fill alpha contributes to Matte coverage. Item decoration and whole-picture fades can be applied with explicit Picture Processes.
