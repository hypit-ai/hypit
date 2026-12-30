import type { NleTextTypography } from "../../delivery/index.js";

export type TextColorPaint =
  | { readonly kind: "solid"; readonly color: string }
  | {
      readonly kind: "linear-gradient";
      readonly angleDeg: number;
      readonly stops: readonly {
        readonly offset: number;
        readonly color: string;
        readonly opacity: number;
      }[];
    }
  | {
      readonly kind: "radial-gradient";
      readonly center: { readonly x: number; readonly y: number };
      readonly stops: readonly {
        readonly offset: number;
        readonly color: string;
        readonly opacity: number;
      }[];
    };

export type TextBoxDecoration = {
  readonly fill?: TextColorPaint;
  readonly border?: {
    readonly color: string;
    readonly widthPx: number;
    readonly style?: "solid" | "dashed" | "dotted";
  };
  readonly paddingPx?: {
    readonly top: number;
    readonly right: number;
    readonly bottom: number;
    readonly left: number;
  };
  readonly radiusPx?: number;
  readonly shadows?: readonly {
    readonly color: string;
    readonly offsetX: number;
    readonly offsetY: number;
    readonly blurPx: number;
    readonly spreadPx: number;
  }[];
};

/** Ordered back-to-front glyph & box Paint layer. */
export type TextPaintLayer =
  | { readonly kind: "fill"; readonly paint: TextColorPaint }
  | {
      readonly kind: "stroke";
      readonly paint: TextColorPaint;
      readonly widthPx: number;
      readonly placement: "center" | "outside";
    }
  | {
      readonly kind: "shadow";
      readonly color: string;
      readonly offsetX: number;
      readonly offsetY: number;
      readonly blurPx: number;
      readonly spreadPx?: number;
    }
  | { readonly kind: "glow"; readonly color: string; readonly blurPx: number; readonly spreadPx?: number }
  | {
      readonly kind: "long-shadow";
      readonly color: string;
      readonly distancePx: number;
      readonly angleDeg: number;
      readonly steps?: number;
    }
  | { readonly kind: "box"; readonly decoration: TextBoxDecoration };

export const textDecorationLines = [
  "underline", "overline", "line-through", "underline overline", "underline line-through",
  "overline line-through", "underline overline line-through",
] as const;

export type TextDecoration = {
  readonly line: typeof textDecorationLines[number];
  readonly color: string;
  readonly thicknessPx: number;
  readonly offsetPx?: number;
  readonly style?: "solid" | "double" | "dotted" | "dashed" | "wavy";
};

export type TextStyle<Typography = NleTextTypography> = {
  readonly typography?: Typography;
  readonly paints?: readonly TextPaintLayer[];
  readonly decoration?: TextDecoration;
  /** Exact inline advance for authored separators that must not inherit a font's space glyph. */
  readonly inlineAdvancePx?: number;
};

export type TextNode<Typography = NleTextTypography> =
  | {
      readonly kind: "text";
      readonly id: string;
      readonly text: string;
      readonly style?: TextStyle<Typography>;
    }
  | {
      readonly kind: "group";
      readonly id: string;
      readonly children: readonly TextNode<Typography>[];
      readonly style?: TextStyle<Typography>;
    }
  | { readonly kind: "break"; readonly id: string };

export type ClosedTextTypography = Omit<NleTextTypography, "fonts"> & {
  readonly fontFamily?: string;
  readonly fontSynthesis?: "none";
};

export type ResolvedTextRun =
  | { readonly kind: "break"; readonly id: string }
  | {
      readonly kind: "text";
      readonly id: string;
      readonly text: string;
      readonly typography: ClosedTextTypography;
      readonly paints: readonly TextPaintLayer[];
      readonly decoration?: TextDecoration;
      readonly inlineAdvancePx?: number;
    };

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

export type TextFineStyle = {
  readonly typography: NleTextTypography;
  readonly paints: readonly TextPaintLayer[];
  readonly decoration?: TextDecoration;
  readonly backdrop?: TextFineBackdrop;
};

export type TextFineParameters = {
  readonly style: TextFineStyle;
  readonly children: readonly TextNode[];
  readonly placement: TextFinePlacement;
  /** Authored source frames per second for sequences and path margin keyframes. */
  readonly motionRate?: { readonly numerator: number; readonly denominator: number };
  readonly sequences?: readonly TextFineSequence[];
};
