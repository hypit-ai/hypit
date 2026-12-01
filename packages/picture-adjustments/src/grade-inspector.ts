import type { NleAdjustmentInspectorDraft, NleInspectorFieldDraft, NleInspectorFormDraft, NleInspectorSlider } from "@hypit/nle/surface";
import {
  gradeControls, gradeCurveDefinitions, gradeCurveMaxPoints, gradeCurveMinimumSpacing, gradeWheels,
  neutralGradeCurve, readGradeParameters, type GradeCurveName, type GradeParameters, type GradeWheel,
} from "./grade.js";

const toneCurveNames = ["luma", "red", "green", "blue"] as const satisfies readonly GradeCurveName[];
const selectionCurveNames = [
  "hueToSaturation", "hueToHue", "hueToLightness", "lightnessToSaturation",
  "saturationToSaturation", "saturationToLightness",
] as const satisfies readonly GradeCurveName[];
const colorRails: Readonly<Partial<Record<string, NleInspectorSlider["rail"]>>> = {
  temperature: "temperature", tint: "tint", saturation: "saturation", vibrance: "vibrance",
};

export function editGrade(operation: unknown, value: unknown) {
  const grade = readGradeParameters(value);
  if (typeof operation !== "object" || operation === null) throw new Error("Picture grade edit is invalid.");
  const edit = operation as Readonly<Record<string, unknown>>;
  const { group, field, row } = edit;
  if ((group === "light" || group === "color" || group === "detail") && typeof field === "string"
    && Object.hasOwn(gradeControls[group], field)) {
    return readGradeParameters({ ...grade, [group]: { ...grade[group], [field]: edit.value } });
  }
  if (group === "hsl") {
    const ranges = grade.hsl ?? [];
    if (edit.action === "add") {
      return readGradeParameters({ ...grade, hsl: [...ranges, {
        id: crypto.randomUUID(),
        select: { color: edit.value, range: { kind: "color", radius: 0.14 } },
        adjust: { hue: 0, saturation: 0, lightness: 0 },
      }] });
    }
    if (ranges.some(range => range.id === row)) {
      if (edit.action === "remove") {
        return readGradeParameters({ ...grade, hsl: ranges.filter(range => range.id !== row) });
      }
      if (typeof field === "string" && Object.hasOwn(gradeControls.hsl, field)) {
        return readGradeParameters({ ...grade, hsl: ranges.map(range => range.id === row
          ? { ...range, adjust: { ...range.adjust, [field]: edit.value } } : range) });
      }
    }
    throw new Error("Picture grade HSL edit is invalid.");
  }
  if (group === "wheels") {
    if (edit.kind === "amount") return readGradeParameters({ ...grade, wheels: { ...grade.wheels, amount: edit.value } });
    if (typeof edit.wheel === "string" && Object.hasOwn(gradeWheels, edit.wheel)) {
      const wheel = edit.wheel as GradeWheel;
      const wheels = { ...grade.wheels };
      if (edit.kind === "reset") {
        delete wheels[wheel];
        return readGradeParameters({ ...grade, wheels });
      }
      const previous = wheels[wheel];
      if (edit.kind === "offset") {
        return readGradeParameters({ ...grade, wheels: { ...wheels, [wheel]: { ...previous, a: edit.a, b: edit.b } } });
      }
      if (edit.kind === "lightness") {
        return readGradeParameters({ ...grade, wheels: { ...wheels, [wheel]: { ...previous, lightness: edit.value } } });
      }
    }
    throw new Error("Picture grade color wheel edit is invalid.");
  }
  if (group === "curves" && typeof row === "string" && Object.hasOwn(gradeCurveDefinitions, row)) {
    const name = row as GradeCurveName;
    const points = [...(grade.curves?.[name] ?? neutralGradeCurve(name))];
    const circular = gradeCurveDefinitions[name].kind === "hue";
    const index = points.findIndex(point => point.id === edit.point);
    if (edit.action === "reset") {
      const curves = { ...grade.curves };
      delete curves[name];
      return readGradeParameters({ ...grade, curves });
    }
    if (edit.action === "insert" && points.length < gradeCurveMaxPoints && typeof edit.point === "string"
      && typeof edit.x === "number" && typeof edit.y === "number") {
      const x = edit.x;
      const right = points.findIndex(point => point.x > x);
      if (right <= 0) throw new Error("Picture grade curve insertion must lie between points.");
      points.splice(right, 0, { id: edit.point, x, y: edit.y });
    } else if (edit.action === "move" && index >= 0 && typeof edit.x === "number" && typeof edit.y === "number") {
      points[index] = { ...points[index]!, x: edit.x, y: edit.y };
      if (circular && (index === 0 || index === points.length - 1)) {
        const opposite = index === 0 ? points.length - 1 : 0;
        points[opposite] = { ...points[opposite]!, y: edit.y };
      }
    } else if (edit.action === "remove" && index > 0 && index < points.length - 1) {
      points.splice(index, 1);
    } else {
      throw new Error("Picture grade curve edit is invalid.");
    }
    return readGradeParameters({ ...grade, curves: { ...grade.curves, [name]: points } });
  }
  if (group === "lut" && field === "path" && typeof edit.value === "string") {
    const { lut, ...base } = grade;
    const path = edit.value.trim();
    return path === "" ? base : readGradeParameters({ ...base, lut: { path, amount: lut?.amount ?? 1 } });
  }
  if (group === "lut" && field === "amount" && grade.lut !== undefined) {
    return readGradeParameters({ ...grade, lut: { ...grade.lut, amount: edit.value } });
  }
  throw new Error("Picture grade edit is invalid.");
}

function numericFields(
  group: Exclude<keyof typeof gradeControls, "wheels">,
  values: Readonly<Record<string, number>> = {},
  row?: string,
  rails: typeof colorRails = group === "color" ? colorRails : {},
): NleInspectorFieldDraft[] {
  return Object.entries(gradeControls[group]).map(([field, control]) => {
    const rail = rails[field];
    return {
      ...control, id: row === undefined ? field : `${row}:${field}`, control: "number", value: values[field] ?? 0,
      slider: { origin: 0, ...(rail === undefined ? {} : { rail }) },
      operation: value => ({ group, field, ...(row === undefined ? {} : { row }), value }),
    };
  });
}

function gradeCurvePlot(
  grade: GradeParameters, names: readonly GradeCurveName[], display?: "stacked",
): NonNullable<NleInspectorFormDraft["curvePlot"]> {
  return {
    ...(display === undefined ? {} : { display }),
    minimumSpacing: gradeCurveMinimumSpacing,
    maximumPoints: gradeCurveMaxPoints,
    curves: names.map(name => {
      const definition = gradeCurveDefinitions[name];
      const initial = neutralGradeCurve(name);
      const points = grade.curves?.[name] ?? initial;
      return {
        id: name, label: definition.label, input: definition.input, points, initialPoints: initial,
        ...(definition.kind === "mapping" ? {} : { offset: {
          maximum: definition.maximum, ...("unit" in definition ? { unit: definition.unit } : {}),
        } }),
      };
    }),
    operation: (row, { kind, ...change }) => ({ group: "curves", row, action: kind, ...change }),
  };
}

export function projectGrade(value: unknown): NleAdjustmentInspectorDraft {
  const grade = readGradeParameters(value);
  const lutFields: NleInspectorFieldDraft[] = [{
    id: "path", label: "路径", control: "text", value: grade.lut?.path ?? "",
    operation: value => ({ group: "lut", field: "path", value }),
  }];
  if (grade.lut !== undefined) lutFields.push({
    id: "amount", label: "强度", control: "number", value: grade.lut.amount * 100,
    minimum: 0, maximum: 100, step: 1, unit: "%", slider: { origin: 0 },
    operation: value => ({ group: "lut", field: "amount", value: Number(value) / 100 }),
  });
  return {
    color: { fields: numericFields("color", grade.color) },
    light: { fields: numericFields("light", grade.light) },
    detail: { fields: numericFields("detail", grade.detail) },
    lut: { fields: lutFields },
    hsl: { fields: [], collections: [{
      id: "ranges", label: "色域", display: "swatches",
      sample: {
        id: "hsl-add", label: "取色并添加色域", control: "color", value: "#808080",
        operation: value => ({ group: "hsl", action: "add", value }),
      },
      rows: (grade.hsl ?? []).map(({ id, select, adjust }) => ({
        id, label: select.color, swatch: select.color, fields: numericFields("hsl", adjust, id, {
          hue: { color: select.color, channel: "hue" },
          saturation: { color: select.color, channel: "chroma" },
          lightness: { color: select.color, channel: "lightness" },
        }),
        ...(Object.values(adjust).some(value => value !== 0) ? { modified: true } : {}),
        actions: [{ id: "remove", label: "删除色域", icon: "trash", operation: () => ({ group: "hsl", row: id, action: "remove" }) }],
      })),
    }] },
    curves: { fields: [],
      curvePlot: gradeCurvePlot(grade, toneCurveNames) },
    "selective-curves": { fields: [],
      curvePlot: gradeCurvePlot(grade, selectionCurveNames, "stacked") },
    wheels: { fields: [], colorWheels: {
      amount: grade.wheels?.amount ?? 1,
      offsetMaximum: gradeControls.wheels.a.maximum, offsetStep: gradeControls.wheels.a.step,
      lightnessMaximum: gradeControls.wheels.lightness.maximum, lightnessStep: gradeControls.wheels.lightness.step,
      wheels: (["shadows", "midtones", "highlights", "global"] as const).map(id => {
        const { a = 0, b = 0, lightness = 0 } = grade.wheels?.[id] ?? {};
        return { id, label: gradeWheels[id], a, b, lightness };
      }),
      operation: edit => ({ group: "wheels", ...edit }),
    } },
  };
}
