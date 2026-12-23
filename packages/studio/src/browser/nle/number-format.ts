function makeNumberFormat(locale: string | undefined) {
  const format = new Intl.NumberFormat(locale, { useGrouping: false, signDisplay: "always" });
  const negative = format.formatToParts(-1.5);
  const decimal = negative.find(part => part.type === "decimal")?.value ?? ".";
  const minus = negative.find(part => part.type === "minusSign")?.value ?? "-";
  const plus = format.formatToParts(1).find(part => part.type === "plusSign")?.value ?? "+";
  const digits = Array.from({ length: 10 }, (_, digit) =>
    format.formatToParts(digit).find(part => part.type === "integer")?.value ?? String(digit));

  return {
    display(value: number, precision?: number) {
      const text = precision === undefined || Number.isInteger(value) || Math.abs(value) < 10 ** -precision
        ? String(value) : value.toFixed(precision).replace(/0+$/u, "").replace(/\.$/u, "");
      return text.replace(/[0-9.+-]/gu, character => {
        if (character === ".") return decimal;
        if (character === "-") return minus;
        if (character === "+") return plus;
        return digits[Number(character)]!;
      });
    },
    parse(value: string) {
      let text = value.trim().replace(/[\u061c\u200e\u200f\u2066-\u2069]/gu, "");
      if (decimal !== "." && text.includes(".")) return undefined;
      text = text.replaceAll(decimal, ".").replaceAll(minus, "-").replaceAll(plus, "+");
      for (const [digit, representation] of digits.entries()) {
        if (representation !== String(digit)) text = text.replaceAll(representation, String(digit));
      }
      if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/iu.test(text)) return undefined;
      const number = Number(text);
      return Number.isFinite(number) ? number : undefined;
    },
  };
}

const formats = new Map<string, ReturnType<typeof makeNumberFormat>>();

export function inspectorNumberFormat() {
  const locale = document.documentElement.lang;
  let format = formats.get(locale);
  if (format === undefined) {
    format = makeNumberFormat(locale || undefined);
    formats.set(locale, format);
  }
  return format;
}

export function decimalParts(value: number) {
  const [mantissa, exponent] = String(value).split("e");
  const point = mantissa!.indexOf(".");
  return {
    digits: BigInt(mantissa!.replace(".", "")),
    scale: (point === -1 ? 0 : mantissa!.length - point - 1) - Number(exponent ?? 0),
  };
}

export function stepDecimal(value: number, increment: number, count = 1): number {
  const base = decimalParts(value), step = decimalParts(increment);
  const scale = Math.max(base.scale, step.scale);
  const ticks = base.digits * 10n ** BigInt(scale - base.scale) + step.digits * 10n ** BigInt(scale - step.scale) * BigInt(count);
  return Number(`${ticks}e${-scale}`);
}

const COMPACT_FIELD_UNITS = new Set(["%", "°", "×", ":1", "px", "s", "ms", "f", "dB", "Hz"]);

/** Curated <=2-char unit whitelist for compact number inputs; longer or obscure units are omitted cleanly. */
export function compactFieldUnit(unit: string | undefined): string | undefined {
  return unit !== undefined && COMPACT_FIELD_UNITS.has(unit) ? unit : undefined;
}

/** Symbol-led units (`%`, `°`, `×`, `:1`) attach directly; letter units (`px`, `dB`, `Hz`, `ms`, `s`, `f`) take a space. */
export function isTightUnit(unit: string): boolean {
  return !/^[A-Za-z]/u.test(unit);
}

export function formatWithUnit(display: string, unit: string | undefined): string {
  if (unit === undefined || unit === "") return display;
  return isTightUnit(unit) ? `${display}${unit}` : `${display} ${unit}`;
}
