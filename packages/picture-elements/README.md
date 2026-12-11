# @hypit/picture-elements

Bundled official baseline Picture components for stickers and parametric vector shapes:

- **`@hypit/picture-elements#hypit-logo`** (`role: "sticker"`): Hypit Mark (`variant: "mark"`) and Full Lockup (`variant: "lockup"`) with customizable `color` and `accent`.
- **`@hypit/picture-elements#shape`** (`role: "shape"`): parametric vector shapes (`kind`: `"rectangle" | "circle" | "triangle" | "star" | "capsule" | "path"` with `p.path` Bezier morphing), `fill: { color, opacity }`, `stroke: { color, width }`, arc-length `Trim Paths`, and `Repeater`.

```json
{
  "kind": "circle",
  "fill": { "color": "#ffffff", "opacity": 0.5 },
  "stroke": { "color": "#e4434d", "width": 4 }
}
```
