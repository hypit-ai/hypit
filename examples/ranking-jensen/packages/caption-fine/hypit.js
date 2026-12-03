import { randomUUID } from "node:crypto";
import { compareExactTemporalValues } from "@hypit/temporal";
import { compileCaptionFine, validateCaptionLineLimit } from "./component.js";
import { editStyle, styleInspector } from "./style-inspector.js";
import { captionPartsForRuns, captionText, editCaptionParts, isCaptionSeparator, readCaptionContent } from "./content.js";
import { validateCaptionSegmentTime } from "./timing.js";

const packageName = "@hypit/caption-fine";
const component = { package: packageName, symbol: "fine" };
const captionStyleGroup = { id: "style", keys: ["style"] };
const captionDuration = { ticks: "2", timeBase: { numerator: 1, denominator: 1 } };

function record(value, label) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object.`);
  }
  return value;
}

function readCaptionText(parameters) {
  return captionText(readCaptionContent(parameters.caption, "Fine Caption").parts);
}

function captionInspector(context) {
  const { parameters } = context.item;
  const { parts, segments } = readCaptionContent(parameters.caption, `Caption ${context.item.id}`);
  const rows = segments.map((segment, index) => {
    const prefix = `segment:${segment.id}`;
    const text = `${prefix}:text`, range = `${prefix}:range`;
    const separator = `${prefix}:separator`, moveBefore = `${prefix}:move-before`;
    const first = index === 0;
    const last = index === segments.length - 1;
    const append = `${prefix}:append`, trailingSeparator = `${prefix}:trailing-separator`;
    const label = `第 ${index + 1} 段`;
    const boundary = (id, label, trailing) => ({
      id, label, control: "text",
      value: captionText(trailing ? parts.slice(segment.end) : parts.slice(segment.from, segment.start)),
      operation: value => ({ kind: "segment.separator.set", id: segment.id, trailing, value }),
    });
    return {
      id: segment.id, label,
      timedText: { text, range, moveBefore, ...(first ? {} : { separator }), ...(last ? { append, trailingSeparator } : {}) },
      fields: [{
        id: text, label: `${label}内容`, control: "multiline", value: captionText(parts.slice(segment.start, segment.end)),
        textOperation: edit => ({ kind: "segment.text.edit", id: segment.id, edit }),
      }, {
        id: range, label: `${label}时刻`, control: "exact-time-range", value: segment.timing ?? null,
        timeRangeOperation: value => ({ kind: "segment.timing.set", id: segment.id, value }),
      }, ...(first ? [] : [boundary(separator, `${label}前空格`, false)]), {
        id: moveBefore, label: `重排${label}`, control: "text", value: "",
        operation: before => ({ kind: "segment.move", id: segment.id, before }),
      }, ...(last ? [{
        id: append, label: "添加字幕段", control: "text", value: "",
        operation: content => ({ kind: "segment.append", id: segment.id, content }),
      }, boundary(trailingSeparator, "末尾空白", true)] : [])],
      actions: first ? [] : [{
        id: "remove", label: `删除${label}`, icon: "trash",
        operation: () => ({ kind: "segment.remove", id: segment.id }),
      }],
    };
  });
  const style = styleInspector(captionStyle(context.item.parameters));
  return {
    ...style,
    fields: [{ id: "style-source", label: "样式", control: "managed-parameter", value: "", parameterGroup: captionStyleGroup },
      ...style.fields],
    collections: [{ id: "caption-times", label: "分段", display: "timed-text", rows }],
  };
}

function editCaptionParameters(operation, context) {
  const parameters = structuredClone(record(context.item.parameters, `Caption ${context.item.id} parameters`));
  const selected = record(operation, `Caption ${context.item.id} operation`);
  if (["segment.text.edit", "segment.timing.set", "segment.separator.set",
    "segment.append", "segment.move", "segment.remove"].includes(selected.kind)) {
    const caption = parameters.caption;
    const label = `Caption ${context.item.id}`;
    const { parts, segments } = readCaptionContent(caption, label);
    const index = segments.findIndex(entry => entry.id === selected.id);
    const segment = segments[index];
    if (segment === undefined) throw new Error(`Caption ${context.item.id} has no segment ${selected.id}.`);
    switch (selected.kind) {
      case "segment.text.edit": {
        const edited = editCaptionParts(parts.slice(segment.start, segment.end), segment.id, selected.edit);
        if (!edited.some(part => part.segment !== undefined)) throw new Error("Caption segment requires visible text.");
        parts.splice(segment.start, segment.end - segment.start, ...edited);
        break;
      }
      case "segment.timing.set": {
        if (selected.value === null) {
          delete caption.timings[segment.id];
          break;
        }
        validateCaptionSegmentTime(selected.value, `${label} segment ${segment.id}`);
        const { start, end } = selected.value;
        const previous = segment.timing;
        caption.timings = { ...caption.timings, [segment.id]: {
          start: previous && compareExactTemporalValues(start, previous.start) === 0 ? previous.start : start,
          end: previous && compareExactTemporalValues(end, previous.end) === 0 ? previous.end : end,
        } };
        break;
      }
      case "segment.separator.set": {
        if (!isCaptionSeparator(selected.value) || typeof selected.trailing !== "boolean"
          || (selected.trailing ? index !== segments.length - 1 : index === 0)) {
          throw new Error("Caption separator requires whitespace at an editable boundary.");
        }
        const [from, to] = selected.trailing ? [segment.end, parts.length] : [segment.from, segment.start];
        if (captionText(parts.slice(from, to)) !== selected.value) {
          parts.splice(from, to - from, ...(selected.value === "" ? [] : [{ text: selected.value }]));
        }
        break;
      }
      case "segment.append": {
        if (index !== segments.length - 1 || typeof selected.content !== "string") {
          throw new Error("Caption append requires text at the end of the list.");
        }
        const added = captionPartsForRuns([{ text: selected.content }], `segment-${randomUUID()}`);
        if (!added.some(part => part.segment !== undefined)) throw new Error("Caption segment requires visible text.");
        parts.push(...added);
        break;
      }
      case "segment.move": {
        const before = selected.before === "" ? segments.length : segments.findIndex(row => row.id === selected.before);
        if (before < 0) throw new Error("Caption segment move requires an existing destination.");
        const destination = before > index ? before - 1 : before;
        if (destination === index) break;
        const bodies = segments.map(row => parts.slice(row.start, row.end));
        const [moved] = bodies.splice(index, 1);
        bodies.splice(destination, 0, moved);
        caption.parts = [...segments.flatMap((row, slot) => [...parts.slice(row.from, row.start), ...bodies[slot]]),
          ...parts.slice(segments.at(-1).end)];
        break;
      }
      case "segment.remove":
        if (index === 0) throw new Error("Caption requires its first segment.");
        parts.splice(segment.from, segment.end - segment.from);
        delete caption.timings[segment.id];
        break;
    }
    readCaptionContent(caption, label);
    validateCaptionLineLimit(caption.parts, captionStyle(parameters));
    return parameters;
  }
  parameters.style = editStyle(selected, captionStyle(parameters), context.item.id);
  validateCaptionLineLimit(parameters.caption.parts, parameters.style);
  return parameters;
}

function captionStyle(parameters) {
  const fields = Object.keys(record(parameters, "Fine Caption parameters"));
  if (fields.length !== 2 || !fields.includes("caption") || !fields.includes("style")) {
    throw new Error("Fine Caption parameters require caption and style.");
  }
  return record(parameters.style, "Fine Caption style");
}

function renderCaption(item) {
  return {
    region: "intrinsic",
    visual: compileCaptionFine({ id: `${item.id}:source`, parameters: item.parameters }, item.resources.resolveTextFont),
  };
}

export const hypitPackage = {
  package: packageName,
  contributions: [
    {
      kind: "hypit.nle-component-definition",
      value: {
        kind: "hypit.nle-component-definition",
        package: packageName,
        components: [{ component, role: "subtitle", parameterGroups: [captionStyleGroup], sourceTime: parameters => {
          const { parts } = readCaptionContent(parameters.caption, "Fine Caption");
          validateCaptionLineLimit(parts, captionStyle(parameters));
          return { kind: "timed" };
        }, readText: readCaptionText }],
      },
    },
    {
      kind: "hypit.nle-inspector-presentation",
      value: {
        kind: "hypit.nle-inspector-presentation",
        package: packageName,
        components: [{ component, title: "字幕", project: captionInspector }],
        operators: [],
      },
    },
    {
      kind: "hypit.nle-authoring",
      value: {
        kind: "hypit.nle-authoring",
        package: packageName,
        components: [{ component, editParameters: editCaptionParameters }],
        operators: [],
      },
    },
    {
      kind: "hypit.nle-render",
      value: { components: [{ symbol: "fine", prepare: renderCaption }] },
    },
  ],
  catalog: [{ id: "caption", title: "Fine Caption", kind: "hypit.nle-component", value: {
    component, duration: captionDuration,
    layout: ({ width, height }) => {
      const boxWidth = width * 0.86;
      const boxHeight = Math.min(width, height) * 0.1;
      return { x: (width - boxWidth) / 2, y: height * 0.88 - boxHeight, width: boxWidth, height: boxHeight, fit: "contain", contentY: 1 };
    },
    parameters: { caption: {
      cueId: "caption", documentId: "inline", role: "caption",
      parts: [{ text: "Subtitle", segment: "segment" }],
      timings: { segment: { start: { ...captionDuration, ticks: "0" }, end: captionDuration } },
    }, style: {
      motionRate: { numerator: 30, denominator: 1 },
      typography: { fonts: ["system-ui", "sans-serif"], fontSizePx: 58, fontWeight: 800, lineHeight: 1.05, letterSpacingPx: 0 },
      color: "#ffffff", maxWordsPerLine: 8,
    } },
  } }],
};
