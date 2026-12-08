import { defineComponent, definePack, msg, p, type NleComponentSceneLayer } from "@hypit/nle/sdk";
import { rankingBoardLocalization } from "./localization.js";

const tiers = [
  { value: "s", label: "S", color: "#ee5f52" },
  { value: "a", label: "A", color: "#f0a04c" },
  { value: "b", label: "B", color: "#f0c84d" },
  { value: "c", label: "C", color: "#ede356" },
  { value: "d", label: "D", color: "#a6da7b" },
] as const;

const tierOptions = tiers.map(({ value, label }) => ({ value, label }));

const zeroTime = { ticks: "0", timeBase: { numerator: 1, denominator: 1 } } as const;
const popDuration = { ticks: "1", timeBase: { numerator: 1, denominator: 3 } } as const;
const stageDuration = { ticks: "1", timeBase: { numerator: 1, denominator: 1 } } as const;
const fadeDuration = { ticks: "1", timeBase: { numerator: 1, denominator: 4 } } as const;

const cardRoundingFragment = `
uniform sampler2D u_signal;
uniform float u_radius;
void main() {
  vec2 pos = u_region.xy + v_uv * u_region.zw;
  vec2 halfSize = u_reference.zw * 0.5;
  vec2 center = u_reference.xy + halfSize;
  float r = clamp(u_radius, 0.0, min(halfSize.x, halfSize.y));
  vec2 q = abs(pos - center) - (halfSize - vec2(r));
  float d = length(max(q, vec2(0.0))) + min(max(q.x, q.y), 0.0) - r;
  float px = max(u_region.z / u_resolution.x, u_region.w / u_resolution.y);
  float mask = 1.0 - smoothstep(-0.5 * px, 0.5 * px, d);
  fragColor = texture(u_signal, v_uv) * mask;
}`;

const cardMotionEvaluator = `
const seconds = v => v === undefined ? 0 : Number(v.ticks) * v.timeBase.numerator / v.timeBase.denominator;
const clamp = x => Math.max(0, Math.min(1, x));
const half = data.cardSize * 0.5;
return frame => {
  const t = seconds(context.controlPosition('time', frame));
  const { entrance, exit } = data;
  const elapsed = t - (entrance.at === undefined ? 0 : seconds(entrance.at));
  let x = 0, y = 0, scale = 1;
  let opacity = entrance.kind === 'ready' || elapsed >= 0 ? 1 : 0;
  if (elapsed >= 0 && entrance.duration !== undefined) {
    const duration = Math.max(1e-6, seconds(entrance.duration));
    if (entrance.kind === 'pop') {
      const p = clamp(elapsed / duration);
      scale = 0.68 + 0.32 * (1 - Math.pow(1 - p, 3)) + Math.sin(Math.PI * p) * 0.1;
      opacity = Math.min(1, p * 4);
    } else if (entrance.kind === 'stage' && elapsed < duration) {
      const holdEnd = duration * clamp(data.stageHoldRatio);
      const appear = Math.min(Math.max(holdEnd, duration * 0.15), duration * 0.5, 1 / 3);
      const moveStart = Math.max(appear * 0.7, holdEnd);
      const moveSpan = Math.max(1e-6, duration - moveStart);
      const p = clamp((elapsed - moveStart) / moveSpan);
      const blend = p * p * p * (p * (p * 6 - 15) + 10);
      const intro = clamp(elapsed / Math.max(1e-6, appear));
      const eased = 1 - Math.pow(1 - intro, 3);
      const fromX = Math.round(data.width * data.stageXRatio) - half - data.x;
      const fromY = Math.round(data.height * data.stageYRatio) - half - data.y;
      const arc = Math.sin(Math.PI * p);
      x = fromX * (1 - blend);
      y = fromY * (1 - blend) - arc * data.stageArcHeight;
      scale = (data.stageSize / data.cardSize) * (0.76 + 0.24 * eased + Math.sin(Math.PI * intro) * 0.06) * (1 - blend) + blend + 0.025 * arc;
      opacity = clamp(intro * 4);
    }
  }
  if (exit.at !== undefined && t >= seconds(exit.at)) {
    opacity *= exit.kind === 'fade'
      ? 1 - clamp((t - seconds(exit.at)) / Math.max(1e-6, seconds(exit.duration)))
      : 0;
  }
  const m = new DOMMatrix()
    .translate(x + half, y + half)
    .scale(scale, scale)
    .translate(-half, -half);
  return {
    transform: Array.from(m.toFloat64Array()),
    opacity,
  };
};`;

const tierBoard = defineComponent({
  id: "tier-board",
  title: msg("board.title", "Tier List"),
  role: "component",
  subcategory: "infographic",
  duration: 8,
  sourceTime: () => ({ kind: "timed" }),
  props: {
    board: p.group({
      label: msg("board.layout", "Board layout"),
      fields: {
        heightRatio: p.number({ label: msg("board.heightRatio", "Board height"), default: 40, min: 20, max: 85, step: 1, unit: "%", slider: true }),
        cornerRadius: p.number({ label: msg("board.cornerRadius", "Card corner radius"), default: 12, min: 0, max: 50, step: 1, unit: "%", slider: true }),
      },
    }),
    stage: p.group({
      label: msg("stage.group", "Fly-in showcase"),
      fields: {
        position: p.vec2({ label: msg("stage.position", "Start position"), default: [20, 30], prefixes: ["X", "Y"], min: 0, max: 100, step: 1, unit: "%" }),
        size: p.number({ label: msg("stage.size", "Showcase size"), default: 168, min: 48, max: 512, step: 2, unit: "px", slider: true }),
        arcHeight: p.number({ label: msg("stage.arcHeight", "Fly-in arc height"), default: 36, min: 0, max: 240, step: 2, unit: "px", slider: true }),
        holdRatio: p.number({ label: msg("stage.holdRatio", "Showcase hold ratio"), default: 42, min: 0, max: 85, step: 1, unit: "%", slider: true }),
      },
    }),
    entries: p.list({
      label: msg("entries.list", "Ranked items"),
      minItems: 1,
      default: [
        { tier: "s", entrance: { kind: "stage", at: { ticks: "0", timeBase: { numerator: 1, denominator: 1 } }, duration: stageDuration }, exit: { kind: "none" } },
        { tier: "a", entrance: { kind: "stage", at: { ticks: "1", timeBase: { numerator: 1, denominator: 1 } }, duration: stageDuration }, exit: { kind: "none" } },
        { tier: "b", entrance: { kind: "pop", at: { ticks: "2", timeBase: { numerator: 1, denominator: 1 } }, duration: popDuration }, exit: { kind: "none" } },
      ],
      item: {
        media: p.asset({ label: msg("entry.media", "Media"), mediaSlot: true, picture: "any" }),
        tier: p.select({ label: msg("entry.tier", "Tier"), default: "s", display: "segments", options: tierOptions }),
        entrance: p.variant({
          label: msg("entry.entrance", "Entrance"),
          default: "stage",
          options: {
            ready: { label: msg("entry.entrance.ready", "Visible from start") },
            cut: {
              label: msg("entry.entrance.cut", "Cut in"),
              fields: {
                at: p.time({ label: msg("entry.entrance.at", "Entrance time"), default: zeroTime }),
              },
            },
            pop: {
              label: msg("entry.entrance.pop", "Pop in"),
              fields: {
                at: p.time({ label: msg("entry.entrance.at", "Entrance time"), default: zeroTime }),
                duration: p.time({ label: msg("entry.entrance.duration", "Entrance duration"), default: popDuration, positive: true }),
              },
            },
            stage: {
              label: msg("entry.entrance.stage", "Showcase & fly in"),
              fields: {
                at: p.time({ label: msg("entry.entrance.at", "Entrance time"), default: zeroTime }),
                duration: p.time({ label: msg("entry.entrance.duration", "Entrance duration"), default: stageDuration, positive: true }),
              },
            },
          },
        }),
        exit: p.variant({
          label: msg("entry.exit", "Exit"),
          default: "none",
          options: {
            none: { label: msg("entry.exit.none", "Keep") },
            cut: {
              label: msg("entry.exit.cut", "Cut out"),
              fields: {
                at: p.time({ label: msg("entry.exit.at", "Exit time"), default: { ticks: "5", timeBase: { numerator: 1, denominator: 1 } } }),
              },
            },
            fade: {
              label: msg("entry.exit.fade", "Fade out"),
              fields: {
                at: p.time({ label: msg("entry.exit.at", "Exit time"), default: { ticks: "5", timeBase: { numerator: 1, denominator: 1 } } }),
                duration: p.time({ label: msg("entry.exit.duration", "Exit duration"), default: fadeDuration, positive: true }),
              },
            },
          },
        }),
      },
    }),
  },
  render: ({ props, sourceSize, resources }) => {
    const width = sourceSize?.width ?? 1920;
    const height = sourceSize?.height ?? 1080;
    const boardHeight = Math.round(height * (props.board.heightRatio / 100));
    const boardTop = height - boardHeight;
    const rowHeight = boardHeight / tiers.length;
    const labelWidth = Math.round(rowHeight * 1.5);
    const maxColumns = Math.max(1, ...tiers.map(tier => props.entries.filter(entry => entry.tier === tier.value).length));
    const available = Math.max(1, width - labelWidth);
    const gap = Math.min(Math.max(4, Math.round(rowHeight * 0.03)), available / (2 * maxColumns + 1));
    const cardSize = Math.max(8, Math.min(rowHeight - gap * 2, (available - (maxColumns + 1) * gap) / maxColumns));
    const cardRadius = Math.round(cardSize * (props.board.cornerRadius / 100));

    const boardHtml = tiers
      .map((tier, index) => `<div data-ranking-tier style="--tier:${tier.color};top:${index * rowHeight}px"><strong>${tier.label}</strong><span></span></div>`)
      .join("");

    const layers: NleComponentSceneLayer[] = [
      {
        id: "board",
        content: {
          kind: "html",
          visual: {
            html: `<div data-ranking><div data-ranking-board>${boardHtml}</div></div>`,
            css: `
:scope > [data-ranking]{position:absolute;inset:0;overflow:hidden;pointer-events:none}
:scope [data-ranking-board]{position:absolute;inset:${boardTop}px 0 0}
:scope [data-ranking-tier]{position:absolute;left:0;right:0;box-sizing:border-box;height:${rowHeight}px;border-top:3px solid #111315;border-inline:3px solid #111315}
:scope [data-ranking-tier]:last-child{border-bottom:3px solid #111315}
:scope [data-ranking-tier] strong{position:absolute;inset:0 auto 0 0;width:${labelWidth}px;display:grid;place-items:center;background:var(--tier);color:#202226;font:700 ${Math.round(rowHeight * 0.34)}px Inter,system-ui,sans-serif}
:scope [data-ranking-tier] span{position:absolute;inset:0 0 0 ${labelWidth}px;background:#24252a}
`,
          },
        },
      },
    ];

    const columns = new Map<string, number>();
    const roundingProcess = cardRadius > 0
      ? [{
          shader: {
            passes: [{ id: "round", fragment: cardRoundingFragment, inputs: { u_signal: "signal" } }],
            uniforms: { u_radius: cardRadius },
            spatial: { clip: "reference" as const },
          },
        }]
      : undefined;

    for (const [index, entry] of props.entries.entries()) {
      const column = columns.get(entry.tier) ?? 0;
      columns.set(entry.tier, column + 1);
      const slot = `entries.${entry.id}.media`;
      const media = resources.media[slot];
      const tierIndex = Math.max(0, tiers.findIndex(tier => tier.value === entry.tier));
      const tierMeta = tiers[tierIndex] ?? tiers[0];
      const x = labelWidth + gap + column * (cardSize + gap);
      const y = boardTop + Math.round(tierIndex * rowHeight + (rowHeight - cardSize) / 2);

      layers.push({
        id: `entry-${entry.id}`,
        rect: { x, y, width: cardSize, height: cardSize },
        fit: "cover",
        content: media?.interpretation?.picture !== undefined
          ? {
              kind: "media",
              input: {
                media,
                fit: "cover",
                timing: { mode: "loop" },
              },
            }
          : {
              kind: "html",
              visual: {
                html: `<div data-ranking-placeholder style="--tier:${tierMeta.color}"><span>#${index + 1}</span></div>`,
                css: `
:scope > [data-ranking-placeholder]{position:absolute;inset:0;display:grid;place-items:center;background:linear-gradient(135deg,color-mix(in srgb,var(--tier) 42%,#1f2025),#1a1b20);border:2px solid color-mix(in srgb,var(--tier) 72%,transparent);box-sizing:border-box}
:scope [data-ranking-placeholder] span{color:#f5f6f8;font:700 ${Math.max(14, Math.round(cardSize * 0.28))}px Inter,system-ui,sans-serif;letter-spacing:0.04em}
`,
              },
            },
        ...(roundingProcess === undefined ? {} : { processes: roundingProcess }),
        controls: ["time"],
        spatial: {
          evaluate: cardMotionEvaluator,
          data: {
            x,
            y,
            width,
            height,
            cardSize,
            entrance: entry.entrance,
            exit: entry.exit,
            stageXRatio: props.stage.position[0] / 100,
            stageYRatio: props.stage.position[1] / 100,
            stageSize: props.stage.size,
            stageArcHeight: props.stage.arcHeight,
            stageHoldRatio: props.stage.holdRatio / 100,
          },
        },
      });
    }

    return {
      kind: "scene",
      region: { x: 0, y: 0, width, height },
      layers,
    };
  },
});

export const hypitPackage = definePack({
  package: "@hypit/ranking-board",
  localization: rankingBoardLocalization,
  entries: [tierBoard],
});
