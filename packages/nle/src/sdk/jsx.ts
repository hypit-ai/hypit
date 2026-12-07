export type HypitRawHtml = { readonly __hypitRawHtml: string };

export type HypitJsxChild =
  | string
  | number
  | boolean
  | null
  | undefined
  | HypitRawHtml
  | readonly HypitJsxChild[];

export type HypitJsxComponent<Props = Record<string, unknown>> = (
  props: Props & { readonly children?: HypitJsxChild },
) => string;

export const Fragment = Symbol.for("hypit.sdk.fragment");

const voidTags = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input",
  "link", "meta", "param", "source", "track", "wbr",
]);

const unitlessCss = new Set([
  "animationIterationCount", "aspectRatio", "columnCount", "fillOpacity",
  "flex", "flexGrow", "flexShrink", "fontWeight", "lineHeight", "opacity",
  "order", "orphans", "scale", "strokeDashoffset", "strokeMiterlimit",
  "strokeOpacity", "strokeWidth", "widows", "zIndex", "zoom",
]);

export function rawHtml(html: string): HypitRawHtml {
  return { __hypitRawHtml: html };
}

function escapeText(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function escapeAttribute(value: string): string {
  return escapeText(value).replaceAll('"', "&quot;");
}

function camelToKebab(name: string): string {
  if (name.startsWith("--")) return name;
  return name.replaceAll(/[A-Z]/gu, match => `-${match.toLowerCase()}`);
}

function serializeStyle(style: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const [key, raw] of Object.entries(style)) {
    if (raw === null || raw === undefined || raw === false) continue;
    const cssKey = camelToKebab(key);
    const value = typeof raw === "number"
      ? (raw === 0 || unitlessCss.has(key) || key.startsWith("--") ? String(raw) : `${raw}px`)
      : String(raw);
    parts.push(`${cssKey}:${value}`);
  }
  return parts.join(";");
}

function renderChild(child: HypitJsxChild): string {
  if (child === null || child === undefined || typeof child === "boolean") return "";
  if (typeof child === "string") return escapeText(child);
  if (typeof child === "number") return String(child);
  if (Array.isArray(child)) return child.map(renderChild).join("");
  if (typeof child === "object" && "__hypitRawHtml" in child) return child.__hypitRawHtml;
  return escapeText(String(child));
}

function normalizeAttributeName(name: string): string {
  if (name === "className") return "class";
  if (name === "htmlFor") return "for";
  if (name === "viewBox" || name === "preserveAspectRatio" || name === "gradientUnits"
    || name === "gradientTransform" || name === "patternUnits" || name === "clipPathUnits"
    || name === "stdDeviation" || name === "baseFrequency" || name === "numOctaves") {
    return name;
  }
  if (/^(?:aria|data)-/u.test(name)) return name;
  if (/^[a-z]+[A-Z]/u.test(name)) return camelToKebab(name);
  return name;
}

/**
 * Stateless JSX runtime compiling component markup directly to deterministic HTML/SVG strings.
 */
export function h(
  tag: string | typeof Fragment | HypitJsxComponent,
  props: Readonly<Record<string, unknown>> | null,
  ...children: HypitJsxChild[]
): string {
  if (tag === Fragment) return children.map(renderChild).join("");
  if (typeof tag === "function") {
    const mergedProps = {
      ...(props ?? {}),
      ...(children.length === 0 ? {} : { children: children.length === 1 ? children[0] : children }),
    };
    return tag(mergedProps);
  }
  let rawInner: string | undefined;
  const attrs: string[] = [];
  if (props !== null && props !== undefined) {
    for (const [key, value] of Object.entries(props)) {
      if (key === "children" || key === "key" || value === undefined || value === null || value === false) continue;
      if (key === "dangerouslySetInnerHTML") {
        if (typeof value === "object" && value !== null && "__html" in value && typeof value.__html === "string") {
          rawInner = value.__html;
        }
        continue;
      }
      const attrName = normalizeAttributeName(key);
      if (attrName === "style" && typeof value === "object" && !Array.isArray(value)) {
        const serialized = serializeStyle(value as Record<string, unknown>);
        if (serialized.length > 0) attrs.push(`style="${escapeAttribute(serialized)}"`);
        continue;
      }
      if (value === true) {
        attrs.push(attrName);
        continue;
      }
      attrs.push(`${attrName}="${escapeAttribute(String(value))}"`);
    }
  }
  const attrText = attrs.length === 0 ? "" : ` ${attrs.join(" ")}`;
  if (voidTags.has(tag.toLowerCase())) return `<${tag}${attrText}>`;
  const body = rawInner ?? children.map(renderChild).join("");
  return `<${tag}${attrText}>${body}</${tag}>`;
}
