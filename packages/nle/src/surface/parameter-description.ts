import type { PackageSymbol } from "../implementation.js";
import type { NleParameterGroup, NlePictureFit } from "../types.js";

/** Package-owned parameter facts. UI controls and localization stay in the presentation contribution. */
export interface NleParameterFields {
  readonly [key: string]: NleParameterField;
}

export type NlePictureInputPortDescription = {
  readonly name: string;
  readonly required?: boolean;
  readonly defaultFit?: NlePictureFit;
  readonly space?: "frame" | "source";
  readonly encoding?: "color" | "data";
};

export type NleDeclaredAssetSlot = {
  readonly slot: string;
  readonly kinds?: readonly string[];
  readonly required?: boolean;
  readonly defaultAsset?: string;
};

export type NleParameterField = {
  readonly description?: string;
  readonly default?: unknown;
  readonly animatable?: true;
} & (
  | { readonly kind: "group"; readonly fields: NleParameterFields }
  | { readonly kind: "list"; readonly item: NleParameterFields; readonly minItems: number; readonly maxItems?: number }
  | { readonly kind: "variant"; readonly options: Readonly<Record<string, NleParameterFields>> }
  | { readonly kind: "select"; readonly options: readonly string[] }
  | { readonly kind: "number" | "vec2"; readonly min?: number; readonly max?: number; readonly step?: number; readonly unit?: string }
  | { readonly kind: "time"; readonly positive?: true; readonly unit?: string }
  | { readonly kind: "asset"; readonly kinds?: readonly string[]; readonly required?: boolean; readonly defaultAsset?: string }
  | { readonly kind: "picture"; readonly required?: boolean; readonly defaultFit?: NlePictureFit; readonly space?: "frame" | "source"; readonly encoding?: "color" | "data" }
  | { readonly kind: "text" | "multiline" | "boolean" | "color" | "font" | "timeRange" | "path" }
);

export type NleParameterDescription = {
  readonly fields: NleParameterFields;
  readonly values: Readonly<Record<string, unknown>>;
  readonly assetSlots: readonly string[];
  readonly declaredAssetSlots?: readonly NleDeclaredAssetSlot[];
  readonly pictureInputs?: readonly NlePictureInputPortDescription[];
};
export type DescribeNleParameters = (parameters: Readonly<Record<string, unknown>>) => NleParameterDescription;

export type NleParameterSchema = {
  readonly symbol: PackageSymbol;
  readonly groups: readonly NleParameterGroup[];
} & (
  | ({ readonly status: "described" } & NleParameterDescription)
  | { readonly status: "undeclared" }
  | { readonly status: "unavailable"; readonly diagnostic: string }
);
