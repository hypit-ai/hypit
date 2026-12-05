import type {
  HtmlTextPaintLayer,
  HtmlTextDecoration,
} from "@hypit/picture-program";
import type { NleTextNode, NleTextTypography } from "@hypit/nle/delivery";

type TextFineExtent = { readonly width: number; readonly height: number };

export type TextFineParagraphPlacement = {
  readonly kind: "paragraph";
  readonly align: "left" | "center" | "right";
};

export type TextFineFlowPlacement = {
  readonly kind: "flow";
  readonly size: TextFineExtent;
  readonly paddingPx: { readonly top: number; readonly right: number; readonly bottom: number; readonly left: number };
  readonly inlineAlign: "left" | "center" | "right" | "justify";
  readonly blockAlign: "start" | "center" | "end";
  readonly wrap: "none" | "word" | "grapheme";
  readonly overflow: "visible" | "clip" | "ellipsis" | "shrink";
  readonly maxLines?: number;
  readonly minimumScale?: number;
  readonly columns: number;
  readonly columnGapPx: number;
};

export type TextFinePointPlacement = {
  readonly kind: "point";
  readonly size: TextFineExtent;
  readonly x: number;
  readonly y: number;
  readonly anchorInline: "start" | "center" | "end";
  readonly anchorBlock: "start" | "center" | "end";
};

export type TextFinePathCommand =
  | { readonly kind: "move" | "line"; readonly x: number; readonly y: number }
  | {
      readonly kind: "quadratic";
      readonly controlX: number;
      readonly controlY: number;
      readonly x: number;
      readonly y: number;
    }
  | {
      readonly kind: "cubic";
      readonly control1X: number;
      readonly control1Y: number;
      readonly control2X: number;
      readonly control2Y: number;
      readonly x: number;
      readonly y: number;
    }
  | { readonly kind: "close" };

export type TextFinePathPlacement = {
  readonly kind: "path";
  readonly size: TextFineExtent;
  readonly commands: readonly TextFinePathCommand[];
  readonly side: "left" | "right";
  readonly orientation: "follow" | "upright";
  readonly startMarginPx: number;
  readonly endMarginPx: number;
  readonly align: "start" | "center" | "end";
  readonly reverse: boolean;
  readonly overflow: "visible" | "clip";
  readonly marginAnimation?: {
    readonly keyframes: readonly {
      readonly atFrame: number;
      readonly startMarginPx: number;
      readonly easing?: "linear" | "ease-in" | "ease-out" | "ease-in-out";
    }[];
  };
};

export type TextFinePlacement = TextFineParagraphPlacement | TextFineFlowPlacement | TextFinePointPlacement | TextFinePathPlacement;

export type TextFineSequenceState = {
  readonly opacity?: number;
  readonly translateXPx?: number;
  readonly translateYPx?: number;
  readonly scale?: number;
  readonly rotateDeg?: number;
  readonly skewXDeg?: number;
  readonly skewYDeg?: number;
  readonly blurPx?: number;
  readonly clipInsetPercent?: {
    readonly top: number;
    readonly right: number;
    readonly bottom: number;
    readonly left: number;
  };
};

export type TextFineSequence = {
  readonly id: string;
  /** Original Text node identities. Omit to animate every Text node. */
  readonly nodes?: readonly string[];
  readonly unit: "node" | "word" | "grapheme";
  readonly order: "forward" | "reverse";
  readonly startFrame: number;
  readonly durationFrames: number;
  readonly staggerFrames: number;
  readonly cycles: number;
  readonly keyframes: readonly {
    readonly atProgress: number;
    readonly easing?: "linear" | "ease-in" | "ease-out" | "ease-in-out";
    readonly state: TextFineSequenceState;
  }[];
};

export type TextFineBackdrop = {
  readonly background: string;
  readonly paddingX: number;
  readonly paddingY: number;
  readonly borderRadius: number;
};

export type TextFineParameters = {
  readonly typography: NleTextTypography;
  readonly paints: readonly HtmlTextPaintLayer[];
  readonly decoration?: HtmlTextDecoration;
  readonly backdrop?: TextFineBackdrop;
  readonly children: readonly NleTextNode[];
  readonly placement: TextFinePlacement;
  /** Authored source frames per second for sequences and path margin keyframes. */
  readonly motionRate?: { readonly numerator: number; readonly denominator: number };
  readonly sequences?: readonly TextFineSequence[];
};
