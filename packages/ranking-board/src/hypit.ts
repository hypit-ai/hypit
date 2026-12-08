import { defineComponent, definePack, p } from "@hypit/nle/sdk";
import type { HtmlVisualDependency } from "@hypit/picture-program";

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

const tierBoard = defineComponent({
  id: "tier-board",
  title: "评级榜单",
  role: "component",
  subcategory: "infographic",
  duration: 8,
  sourceTime: () => ({ kind: "timed" }),
  props: {
    board: p.group({
      label: "榜单布局",
      fields: {
        heightRatio: p.number({ label: "榜单高度占比", default: 40, min: 20, max: 85, step: 1, unit: "%", slider: true }),
        cornerRadius: p.number({ label: "卡片圆角", default: 12, min: 0, max: 50, step: 1, unit: "%", slider: true }),
      },
    }),
    stage: p.group({
      label: "飞入展示形态",
      fields: {
        position: p.vec2({ label: "展示初始位置", default: [20, 30], prefixes: ["X", "Y"], min: 0, max: 100, step: 1, unit: "%" }),
        size: p.number({ label: "展示尺寸", default: 168, min: 48, max: 512, step: 2, unit: "px", slider: true }),
        arcHeight: p.number({ label: "飞入弧高", default: 36, min: 0, max: 240, step: 2, unit: "px", slider: true }),
        holdRatio: p.number({ label: "展示停顿占比", default: 42, min: 0, max: 85, step: 1, unit: "%", slider: true }),
      },
    }),
    entries: p.list({
      label: "上榜对象",
      minItems: 1,
      default: [
        { tier: "s", entrance: { kind: "stage", at: { ticks: "0", timeBase: { numerator: 1, denominator: 1 } }, duration: stageDuration }, exit: { kind: "none" } },
        { tier: "a", entrance: { kind: "stage", at: { ticks: "1", timeBase: { numerator: 1, denominator: 1 } }, duration: stageDuration }, exit: { kind: "none" } },
        { tier: "b", entrance: { kind: "pop", at: { ticks: "2", timeBase: { numerator: 1, denominator: 1 } }, duration: popDuration }, exit: { kind: "none" } },
      ],
      item: {
        media: p.asset({ label: "素材", mediaSlot: true, picture: "constant" }),
        tier: p.select({ label: "档位", default: "s", display: "segments", options: tierOptions }),
        entrance: p.variant({
          label: "入场",
          default: "stage",
          options: {
            ready: { label: "起始可见" },
            cut: {
              label: "直接出现",
              fields: {
                at: p.time({ label: "入场时刻", default: zeroTime }),
              },
            },
            pop: {
              label: "原位弹入",
              fields: {
                at: p.time({ label: "入场时刻", default: zeroTime }),
                duration: p.time({ label: "入场时长", default: popDuration, positive: true }),
              },
            },
            stage: {
              label: "展示后入榜",
              fields: {
                at: p.time({ label: "入场时刻", default: zeroTime }),
                duration: p.time({ label: "入场时长", default: stageDuration, positive: true }),
              },
            },
          },
        }),
        exit: p.variant({
          label: "出场",
          default: "none",
          options: {
            none: { label: "保留" },
            cut: {
              label: "直接消失",
              fields: {
                at: p.time({ label: "出场时刻", default: { ticks: "5", timeBase: { numerator: 1, denominator: 1 } } }),
              },
            },
            fade: {
              label: "淡出",
              fields: {
                at: p.time({ label: "出场时刻", default: { ticks: "5", timeBase: { numerator: 1, denominator: 1 } } }),
                duration: p.time({ label: "出场时长", default: fadeDuration, positive: true }),
              },
            },
          },
        }),
      },
    }),
  },
  render: ({ id, props, sourceSize, resources }) => {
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

    const columns = new Map<string, number>();
    const dependencies: HtmlVisualDependency[] = [];

    const placed = props.entries.map((entry, index) => {
      const column = columns.get(entry.tier) ?? 0;
      columns.set(entry.tier, column + 1);
      const slot = `entries.${entry.id}.media`;
      const picture = resources.media[slot];
      let depId: string | undefined;
      if (picture !== undefined) {
        if (picture.interpretation?.picture?.kind !== "constant") {
          throw new Error(`Ranking Board ${id} entry ${entry.id} requires a still image.`);
        }
        depId = `${id}-${slot}`.replace(/[^A-Za-z0-9_.:#-]/gu, "-");
        dependencies.push({
          id: depId,
          kind: "picture",
          resource: picture.resource,
          picture: picture.interpretation.picture.interpretation.picture,
        });
      }
      const tierIndex = Math.max(0, tiers.findIndex(tier => tier.value === entry.tier));
      const tierMeta = tiers[tierIndex] ?? tiers[0];
      return {
        id: entry.id,
        label: String(index + 1),
        tierColor: tierMeta.color,
        depId,
        entrance: entry.entrance,
        exit: entry.exit,
        x: labelWidth + gap + column * (cardSize + gap),
        y: boardTop + Math.round(tierIndex * rowHeight + (rowHeight - cardSize) / 2),
      };
    });

    const boardHtml = tiers
      .map((tier, index) => `<div data-ranking-tier style="--tier:${tier.color};top:${index * rowHeight}px"><strong>${tier.label}</strong><span></span></div>`)
      .join("");

    const entriesHtml = placed
      .map(entry => entry.depId !== undefined
        ? `<div data-ranking-entry style="left:${entry.x}px;top:${entry.y}px"><img src="hypit-dependency://${encodeURIComponent(entry.depId)}" alt=""/></div>`
        : `<div data-ranking-entry data-ranking-placeholder style="left:${entry.x}px;top:${entry.y}px;--tier:${entry.tierColor}"><span>#${entry.label}</span></div>`)
      .join("");

    return {
      region: { x: 0, y: 0, width, height },
      dependencies,
      data: {
        placed: placed.map(({ entrance, exit, x, y }) => ({ entrance, exit, x, y })),
        cardSize,
        width,
        height,
        stageXRatio: props.stage.position[0] / 100,
        stageYRatio: props.stage.position[1] / 100,
        stageSize: props.stage.size,
        stageArcHeight: props.stage.arcHeight,
        stageHoldRatio: props.stage.holdRatio / 100,
      },
      html: `<div data-ranking><div data-ranking-board>${boardHtml}</div>${entriesHtml}</div>`,
      css: `
:scope > [data-ranking]{position:absolute;inset:0;overflow:hidden;pointer-events:none}
:scope [data-ranking-board]{position:absolute;inset:${boardTop}px 0 0}
:scope [data-ranking-tier]{position:absolute;left:0;right:0;box-sizing:border-box;height:${rowHeight}px;border-top:3px solid #111315;border-inline:3px solid #111315}
:scope [data-ranking-tier]:last-child{border-bottom:3px solid #111315}
:scope [data-ranking-tier] strong{position:absolute;inset:0 auto 0 0;width:${labelWidth}px;display:grid;place-items:center;background:var(--tier);color:#202226;font:700 ${Math.round(rowHeight * 0.34)}px Inter,system-ui,sans-serif}
:scope [data-ranking-tier] span{position:absolute;inset:0 0 0 ${labelWidth}px;background:#24252a}
:scope [data-ranking-entry]{position:absolute;width:${cardSize}px;height:${cardSize}px;overflow:hidden;border-radius:${cardRadius}px;will-change:transform,opacity,filter}
:scope [data-ranking-entry] img{display:block;width:100%;height:100%;object-fit:cover}
:scope [data-ranking-placeholder]{display:grid;place-items:center;background:linear-gradient(135deg,color-mix(in srgb,var(--tier) 42%,#1f2025),#1a1b20);border:2px solid color-mix(in srgb,var(--tier) 72%,transparent);box-sizing:border-box}
:scope [data-ranking-placeholder] span{color:#f5f6f8;font:700 ${Math.max(14, Math.round(cardSize * 0.28))}px Inter,system-ui,sans-serif;letter-spacing:0.04em}
`,
      setup: `
const seconds = v => Number(v.ticks) * v.timeBase.numerator / v.timeBase.denominator;
const clamp = x => Math.max(0, Math.min(1, x));
const elements = [...root.querySelectorAll('[data-ranking-entry]')];
return sourceTime => {
  const t = seconds(sourceTime);
  for (const [index, entry] of data.placed.entries()) {
    const element = elements[index];
    if (element === undefined) continue;
    const { entrance, exit } = entry;
    const elapsed = t - (entrance.at === undefined ? 0 : seconds(entrance.at));
    let x = 0, y = 0, scale = 1, blur = 0, layer = 30;
    let opacity = entrance.kind === 'ready' || elapsed >= 0 ? 1 : 0;
    if (elapsed >= 0 && entrance.duration !== undefined) {
      const duration = Math.max(1e-6, seconds(entrance.duration));
      if (entrance.kind === 'pop') {
        const p = clamp(elapsed / duration);
        scale = 0.68 + 0.32 * (1 - Math.pow(1 - p, 3)) + Math.sin(Math.PI * p) * 0.1;
        opacity = Math.min(1, p * 4);
        blur = Math.pow(1 - p, 3) * 1.2;
      } else if (entrance.kind === 'stage' && elapsed < duration) {
        const holdEnd = duration * clamp(data.stageHoldRatio);
        const appear = Math.min(Math.max(holdEnd, duration * 0.15), duration * 0.5, 1 / 3);
        const moveStart = Math.max(appear * 0.7, holdEnd);
        const moveSpan = Math.max(1e-6, duration - moveStart);
        const p = clamp((elapsed - moveStart) / moveSpan);
        const blend = p * p * p * (p * (p * 6 - 15) + 10);
        const intro = clamp(elapsed / Math.max(1e-6, appear));
        const eased = 1 - Math.pow(1 - intro, 3);
        const fromX = Math.round(data.width * data.stageXRatio) - data.cardSize / 2 - entry.x;
        const fromY = Math.round(data.height * data.stageYRatio) - data.cardSize / 2 - entry.y;
        const arc = Math.sin(Math.PI * p);
        x = fromX * (1 - blend);
        y = fromY * (1 - blend) - arc * data.stageArcHeight;
        scale = (data.stageSize / data.cardSize) * (0.76 + 0.24 * eased + Math.sin(Math.PI * intro) * 0.06) * (1 - blend) + blend + 0.025 * arc;
        opacity = clamp(intro * 4);
        blur = (1 - eased) * 1.6;
        layer = 25;
      }
    }
    if (exit.at !== undefined && t >= seconds(exit.at)) {
      opacity *= exit.kind === 'fade'
        ? 1 - clamp((t - seconds(exit.at)) / Math.max(1e-6, seconds(exit.duration)))
        : 0;
    }
    element.style.opacity = String(opacity);
    element.style.transform = 'translate(' + x + 'px,' + y + 'px) scale(' + scale + ')';
    element.style.filter = 'blur(' + blur + 'px) drop-shadow(0 7px 10px rgba(0,0,0,.22))';
    element.style.zIndex = String(layer);
  }
};
`,
    };
  },
});

export const hypitPackage = definePack({
  package: "@hypit/ranking-board",
  entries: [tierBoard],
});
