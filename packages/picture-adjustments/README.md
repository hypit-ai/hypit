# @hypit/picture-adjustments

First-party, selectable NLE picture adjustment package for SDR sRGB. It supplies the `grade` Operator, an Inspector and
two catalog offerings. After installing it, add this selection to `hypit.project.json`:

```json
{ "name": "@hypit/picture-adjustments", "catalog": ["grade", "lift-shadows"] }
```

`grade` starts from neutral values. `lift-shadows` starts with a small exposure lift and softer contrast.
Both create a five-second Adjustment Item, using the playhead or drop location selected by the caller.
Every placement has its own parameters. A timeline Adjust processes the Picture accumulated below its track.
Project authors can also use `gradeOperator` and `neutralGradeParameters()` in a Present-local Picture Process.

Select the Adjustment Item to edit one grade. Studio currently exposes the values and curve points through its
generic numeric fields and row actions. Project programs can write the same value using `GradeParameters`.

| Field | Controls |
| --- | --- |
| `light` | EV exposure, contrast, highlights, shadows, whites and blacks |
| `color` | Temperature, tint, saturation and vibrance |
| `hsl` | Ordered colour ranges with a stable ID, sRGB sample, selection radius and hue, saturation and lightness adjustments |
| `curves` | L/R/G/B mappings and six selective curves. Points carry `id`, normalized `x` and `y`. Mapping Y is absolute and selective Y is a signed change. |
| `wheels` | Global, shadows, midtones and highlights, using Oklab `a`/`b`, lightness and a shared amount |
| `detail` | Sharpen, clarity and vignette |
| `lut` | A project-relative 3D `.cube` path and amount |

An absent optional control contributes no change. Curve X is strictly increasing, with endpoints at 0 and 1.
Hue-based curves join continuously at the endpoints. Enter a path such as `looks/warm-highlights.cube` to
choose a LUT. Strength is shown as a percentage. Clearing the path removes the LUT. The effect preserves
input geometry and the alpha of the raster it receives.

New grades start with eight editable hue ranges. Studio's eyedropper appends a range around the sampled screen colour.
Each swatch is its own record, including swatches with the same sRGB value.

```json
{
  "light": { "exposure": 0.5, "contrast": 0 },
  "color": { "temperature": 0, "tint": 0, "saturation": -0.1 },
  "hsl": [
    {
      "id": "blue-sky",
      "select": { "color": "#428CF1", "range": { "kind": "hue", "radius": 45 } },
      "adjust": { "saturation": -0.2 }
    }
  ],
  "wheels": { "shadows": { "b": -0.01 }, "amount": 0.5 },
  "lut": { "path": "looks/warm-highlights.cube", "amount": 0.35 }
}
```

The package validates these closed parameters. See the [adjustment design](../../design/nle-picture-adjustment.md)
for the parameter ranges, working colour domain and evaluation order.
