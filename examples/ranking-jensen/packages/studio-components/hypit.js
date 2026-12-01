import { renderFlag } from "./flag.js";

const packageName = "@hypit/studio-components";
const title = { package: packageName, symbol: "Title" };
const subtitle = { package: packageName, symbol: "Subtitle" };
const flag = { package: packageName, symbol: "Flag" };

function stringParameter(parameters, name, fallback) {
  const value = parameters[name];
  return typeof value === "string" ? value : fallback;
}

function parameterEdit(operation, context) {
  if (operation === null || typeof operation !== "object" || Array.isArray(operation)) {
    throw new Error("Title parameter operation must be an object.");
  }
  const { field, value } = operation;
  if ((field !== "eyebrow" && field !== "title" && field !== "accent") || typeof value !== "string") {
    throw new Error("Title parameter operation is invalid.");
  }
  return { ...context.item.parameters, [field]: value };
}

function titleViewport(parameters) {
  const { viewport } = parameters;
  if (viewport === null || typeof viewport !== "object" || Object.keys(viewport).length !== 2
      || ![viewport.width, viewport.height].every(value => typeof value === "number" && Number.isFinite(value) && value > 0)) {
    throw new Error("Studio Title viewport requires positive width and height.");
  }
  return viewport;
}

function renderTitle(item, alignment) {
  const { width, height } = titleViewport(item.parameters);
  return {
    region: { x: 0, y: 0, width, height },
    visual: {
      html: '<div data-title><div data-eyebrow></div><div data-heading></div></div>',
      css: `:scope > [data-title] {
        position: absolute; inset: 0; display: flex; flex-direction: column; justify-content: center;
        align-items: ${alignment}; gap: ${height * .06}px;
        color: white; font: 700 ${height * .34}px/1.05 system-ui, sans-serif;
        text-shadow: 0 2px 10px #0d191e;
      }
      :scope [data-eyebrow] { font-size: ${height * .13}px; letter-spacing: .12em; }
      :scope [data-eyebrow]:empty { display: none; }`,
      data: {
        eyebrow: stringParameter(item.parameters, "eyebrow", "TITLE"),
        heading: stringParameter(item.parameters, "title", "Editorial title"),
        accent: stringParameter(item.parameters, "accent", "#73e6b5"),
      },
      setup: `
        const eyebrow = root.querySelector('[data-eyebrow]');
        const heading = root.querySelector('[data-heading]');
        eyebrow.textContent = data.eyebrow;
        heading.textContent = data.heading;
        eyebrow.style.color = data.accent;
        if (data.eyebrow === '') heading.style.color = data.accent;
        return () => {};
      `,
    },
  };
}

function sourceTime(parameters) {
  titleViewport(parameters);
  return { kind: "constant" };
}

function readText(parameters) {
  return [stringParameter(parameters, "eyebrow", "TITLE"), stringParameter(parameters, "title", "Editorial title")]
    .filter(Boolean).join("\n");
}

function headingFields(parameters) {
  return [{
    id: "eyebrow",
    label: "Eyebrow",
    control: "text",
    value: stringParameter(parameters, "eyebrow", "TITLE"),
    operation: value => ({ field: "eyebrow", value }),
  }, {
    id: "title",
    label: "Title",
    control: "text",
    value: stringParameter(parameters, "title", "Editorial title"),
    operation: value => ({ field: "title", value }),
  }];
}

function accentField(parameters) {
  return {
    id: "accent",
    label: "Accent",
    control: "color",
    value: stringParameter(parameters, "accent", "#73e6b5"),
    operation: value => ({ field: "accent", value }),
  };
}

export const hypitPackage = {
  package: packageName,
  contributions: [{
    kind: "hypit.nle-authoring",
    value: {
      kind: "hypit.nle-authoring",
      package: packageName,
      components: [title, subtitle].map(component => ({ component, editParameters: parameterEdit })),
      operators: [],
    },
  }, {
    kind: "hypit.nle-component-definition",
    value: {
      kind: "hypit.nle-component-definition",
      package: packageName,
      components: [
        { component: title, role: "text", sourceTime, readText },
        { component: subtitle, role: "subtitle", sourceTime, readText },
        { component: flag, role: "picture", sourceTime: () => ({ kind: "timed" }) },
      ],
    },
  }, {
    kind: "hypit.nle-inspector-presentation",
    value: {
      kind: "hypit.nle-inspector-presentation",
      package: packageName,
      components: [{
        component: title, title: "Title",
        project: ({ item }) => ({
          fields: [...headingFields(item.parameters), accentField(item.parameters)],
        }),
      }, {
        component: subtitle, title: "Subtitle",
        project: ({ item }) => ({
          fields: [...headingFields(item.parameters), accentField(item.parameters)],
        }),
      }],
      operators: [],
    },
  }, {
    kind: "hypit.nle-render",
    value: { components: [
      { symbol: title.symbol, render: item => renderTitle(item, "flex-start") },
      { symbol: subtitle.symbol, render: item => renderTitle(item, "center") },
      { symbol: flag.symbol, render: renderFlag },
    ] },
  }],
  catalog: [{
    id: "editorial-title",
    kind: "hypit.nle-component",
    title: "Editorial title",
    value: {
      component: title,
      parameters: {
        viewport: { width: 1680, height: 300 },
        eyebrow: "HYPIT",
        title: "A new way to edit",
        accent: "#73e6b5"
      },
      duration: { ticks: "4", timeBase: { numerator: 1, denominator: 1 } },
      layout: { x: 120, y: 124, width: 1680, height: 300, fit: "contain" }
    }
  }, {
    id: "subtitle",
    kind: "hypit.nle-component",
    title: "Subtitle",
    value: {
      component: subtitle,
      parameters: { viewport: { width: 1680, height: 140 }, eyebrow: "", title: "Subtitle", accent: "#ffffff" },
      duration: { ticks: "3", timeBase: { numerator: 1, denominator: 1 } },
      layout: { x: 120, y: 860, width: 1680, height: 140, fit: "contain" }
    }
  }, {
    id: "flag",
    kind: "hypit.nle-component",
    title: "Flag",
    value: {
      component: flag,
      parameters: {},
      duration: { ticks: "4", timeBase: { numerator: 1, denominator: 1 } },
      layout: { x: 480, y: 270, width: 960, height: 540, fit: "fill" },
    }
  }]
};
