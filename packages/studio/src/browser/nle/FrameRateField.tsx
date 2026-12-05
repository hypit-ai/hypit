import { rational, type TemporalRate } from "@hypit/temporal/algebra";
import { SelectField } from "./controls.js";
import { inspectorNumberFormat } from "./number-format.js";

const frameRates: readonly TemporalRate[] = [
  { numerator: 24_000, denominator: 1001 },
  { numerator: 24, denominator: 1 },
  { numerator: 25, denominator: 1 },
  { numerator: 30_000, denominator: 1001 },
  { numerator: 30, denominator: 1 },
  { numerator: 48, denominator: 1 },
  { numerator: 50, denominator: 1 },
  { numerator: 60_000, denominator: 1001 },
  { numerator: 60, denominator: 1 },
  { numerator: 100, denominator: 1 },
  { numerator: 120_000, denominator: 1001 },
  { numerator: 120, denominator: 1 },
];

function rateKey(rate: TemporalRate): string {
  const { numerator, denominator } = rational(BigInt(rate.numerator), BigInt(rate.denominator));
  return `${numerator}/${denominator}`;
}

export function FrameRateField({ label, value, disabled, onChange, menuClassName }: {
  readonly label: string;
  readonly value: TemporalRate;
  readonly disabled: boolean;
  readonly onChange: (rate: TemporalRate) => void;
  readonly menuClassName?: string;
}) {
  const key = rateKey(value);
  const format = inspectorNumberFormat();
  const options = frameRates.map(rate => ({ value: rateKey(rate), label: format.display(rate.numerator / rate.denominator, 3) }));
  return <SelectField label={label} value={key} disabled={disabled}
    {...(menuClassName === undefined ? {} : { menuClassName })}
    options={options.some(option => option.value === key) ? options
      : [{ value: key, label: key.endsWith("/1") ? key.slice(0, -2) : key, disabled: true }, ...options]}
    onChange={next => {
      const selected = frameRates.find(rate => rateKey(rate) === next);
      if (selected !== undefined) onChange(selected);
    }}/>;
}
