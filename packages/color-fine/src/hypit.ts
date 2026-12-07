import type { NleAuthoringContribution, NleInspectorPresentationContribution } from "@hypit/nle/surface";
import type { NleRenderContribution } from "@hypit/nle/delivery";
import type { HypitPackageModule } from "@hypit/project";
import { neutralColorFineParameters } from "./parameters.js";
import { renderColorFine, renderLutFilter } from "./render.js";
import { editColorFine, editLutFilter, projectColorFine, projectLutFilter } from "./inspector.js";

const packageName = "@hypit/color-fine";
const duration = { ticks: "5", timeBase: { numerator: 1, denominator: 1 } };
const gradeSymbol = { package: packageName, symbol: "grade" };
const lutSymbol = { package: packageName, symbol: "lut" };

const authoring: NleAuthoringContribution = {
  kind: "hypit.nle-authoring",
  package: packageName,
  components: [],
  operators: [
    { operator: gradeSymbol, editParameters: (operation, { parameters }) => editColorFine(operation, parameters) },
    { operator: lutSymbol, editParameters: (operation, { parameters }) => editLutFilter(operation, parameters) },
  ],
};

const inspector: NleInspectorPresentationContribution = {
  kind: "hypit.nle-inspector-presentation",
  package: packageName,
  components: [],
  operators: [
    {
      operator: gradeSymbol,
      title: "调节",
      titleMessage: "grade.title",
      processTiming: false,
      project: ({ parameters }, text) => projectColorFine(parameters, text),
    },
    {
      operator: lutSymbol,
      title: "LUT 滤镜",
      titleMessage: "lut.title",
      processTiming: false,
      project: ({ parameters }, text) => projectLutFilter(parameters, text),
    },
  ],
};

const render: NleRenderContribution = {
  pictureProcesses: [
    { symbol: "grade", render: (_value, { parameters, controlDuration }) => renderColorFine(parameters, controlDuration) },
    { symbol: "lut", render: (_value, { parameters }) => renderLutFilter(parameters) },
  ],
};

export const hypitPackage = {
  package: packageName,
  localization: {
    defaultLocale: "zh-CN",
    messages: {
      "zh-CN": {
        "grade.title": "调节",
        "lut.title": "LUT 滤镜",
        "area.light": "明暗", "area.color": "色彩", "area.detail": "细节与质感", "area.lut": "LUT",
        "area.hsl": "HSL", "area.curves": "明度与 RGB 曲线", "area.selective-curves": "选择性曲线", "area.wheels": "色轮",
        "grade.exposure": "曝光", "grade.contrast": "对比度", "grade.highlights": "高光", "grade.shadows": "阴影",
        "grade.whites": "白位", "grade.blacks": "黑位", "grade.temperature": "色温", "grade.tint": "色调",
        "grade.saturation": "饱和度", "grade.vibrance": "自然饱和度", "grade.sharpen": "锐化", "grade.grain": "颗粒",
        "grade.fade": "褪色", "grade.clarity": "清晰度", "grade.vignette": "暗角",
        "grade.hsl.hue": "色相偏移", "grade.hsl.saturation": "饱和度", "grade.hsl.lightness": "明度",
        "grade.hsl.ranges": "色域", "grade.hsl.add": "取色并添加色域", "grade.hsl.remove": "删除色域",
        "grade.wheel.global": "全局", "grade.wheel.shadows": "阴影", "grade.wheel.midtones": "中间调", "grade.wheel.highlights": "高光",
        "grade.curve.luma": "明度", "grade.curve.red": "红", "grade.curve.green": "绿", "grade.curve.blue": "蓝",
        "grade.curve.hueToHue": "色相 → 色相", "grade.curve.hueToSaturation": "色相 → 饱和度", "grade.curve.hueToLightness": "色相 → 明度",
        "grade.curve.lightnessToSaturation": "明度 → 饱和度", "grade.curve.saturationToSaturation": "饱和度 → 饱和度", "grade.curve.saturationToLightness": "饱和度 → 明度",
        "grade.lut.path": "LUT", "grade.lut.amount": "强度",
      },
      en: {
        "grade.title": "Adjustment",
        "lut.title": "LUT Filter",
        "area.light": "Light", "area.color": "Color", "area.detail": "Detail & texture", "area.lut": "LUT",
        "area.hsl": "HSL", "area.curves": "Luma & RGB curves", "area.selective-curves": "Selective curves", "area.wheels": "Color wheels",
        "grade.exposure": "Exposure", "grade.contrast": "Contrast", "grade.highlights": "Highlights", "grade.shadows": "Shadows",
        "grade.whites": "Whites", "grade.blacks": "Blacks", "grade.temperature": "Temperature", "grade.tint": "Tint",
        "grade.saturation": "Saturation", "grade.vibrance": "Vibrance", "grade.sharpen": "Sharpen", "grade.grain": "Grain",
        "grade.fade": "Fade", "grade.clarity": "Clarity", "grade.vignette": "Vignette",
        "grade.hsl.hue": "Hue shift", "grade.hsl.saturation": "Saturation", "grade.hsl.lightness": "Lightness",
        "grade.hsl.ranges": "Color ranges", "grade.hsl.add": "Pick a color to add a range", "grade.hsl.remove": "Remove range",
        "grade.wheel.global": "Global", "grade.wheel.shadows": "Shadows", "grade.wheel.midtones": "Midtones", "grade.wheel.highlights": "Highlights",
        "grade.curve.luma": "Luma", "grade.curve.red": "Red", "grade.curve.green": "Green", "grade.curve.blue": "Blue",
        "grade.curve.hueToHue": "Hue vs hue", "grade.curve.hueToSaturation": "Hue vs saturation", "grade.curve.hueToLightness": "Hue vs lightness",
        "grade.curve.lightnessToSaturation": "Lightness vs saturation", "grade.curve.saturationToSaturation": "Saturation vs saturation", "grade.curve.saturationToLightness": "Saturation vs lightness",
        "grade.lut.path": "LUT", "grade.lut.amount": "Amount",
      },
    },
  },
  contributions: [
    { kind: authoring.kind, value: authoring },
    { kind: inspector.kind, value: inspector },
    { kind: "hypit.nle-render", value: render },
  ],
  catalog: [
    {
      id: "adjustment",
      title: "调节",
      titleMessage: "grade.title",
      kind: "hypit.nle-adjust",
      value: {
        role: "adjustment",
        operator: gradeSymbol,
        parameters: neutralColorFineParameters(),
        duration,
        onItem: { medium: "picture", operator: gradeSymbol, parameters: neutralColorFineParameters() },
      },
    },
    {
      id: "lut-filter",
      title: "LUT 滤镜",
      titleMessage: "lut.title",
      kind: "hypit.nle-adjust",
      value: {
        role: "filter",
        operator: lutSymbol,
        parameters: { amount: 1 },
        duration,
        onItem: { medium: "picture", operator: lutSymbol, parameters: { amount: 1 } },
      },
    },
  ],
} satisfies HypitPackageModule;
