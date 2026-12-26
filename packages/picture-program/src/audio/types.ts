import type { ResolvedMedia } from "@hypit/media";
import type { ExactRationalWire, LocalTemporalDomain, TemporalMap, TemporalRange } from "@hypit/temporal";

export type AudioAutomationEasing =
  | "linear"
  | "hold"
  | "ease"
  | "ease-in"
  | "ease-out"
  | "ease-in-out"
  | "equal-power-in"
  | "equal-power-out"
  | readonly [number, number, number, number];

export type AudioAutomationKeyframe = {
  /** Exact rational timestamp `[numerator, denominator]` (base-10 BigInt strings) for sample-exact boundary evaluation. */
  readonly time: ExactRationalWire;
  readonly value: number;
  readonly easing?: AudioAutomationEasing;
};

export type AudioAutomationTrack = {
  readonly loop?: "cycle" | "pingpong" | "offset" | "continue";
  readonly min?: number;
  readonly max?: number;
  readonly keyframes: readonly AudioAutomationKeyframe[];
};

export type AudioFilterProgram = {
  /** One filter graph fragment using `{{input:name}}`, `{{control:name}}`, `{{sendcmd:name}}`, `{{local:name}}`, `{{sampleRate}}`, `{{instance}}` and `{{output}}`. */
  readonly filter: string;
  readonly controls: Readonly<Record<string, TemporalMap>>;
  /** Optional declarative linear gain factor (>= 0) when this filter is a pure static scalar gain (enables direct WebAudio fast-path without parsing FFmpeg filter strings). */
  readonly staticGain?: number;
};

export type AudioProgramNode =
  | { readonly kind: "silence"; readonly id: string }
  | {
      readonly kind: "composition";
      readonly id: string;
      readonly program: AudioProgram;
      readonly targetStart: import("@hypit/temporal").ExactTemporalValue;
      readonly mapping: TemporalMap;
      /** Independent read boundaries on the second map stage's target clock. */
      readonly boundaries?: readonly import("@hypit/temporal").ExactTemporalValue[];
    }
  | {
      readonly kind: "media";
      readonly id: string;
      readonly media: ResolvedMedia;
      readonly targetStart: import("@hypit/temporal").ExactTemporalValue;
      readonly targetRange: TemporalRange;
      readonly mapping: TemporalMap;
    }
  | { readonly kind: "restrict"; readonly id: string; readonly input: string; readonly range: TemporalRange }
  | { readonly kind: "mix"; readonly id: string; readonly inputs: readonly string[] }
  | {
      readonly kind: "automation";
      readonly id: string;
      readonly input: string;
      /** Linear gain (>= 0), static or time-varying on the Composition clock. Defaults to 1. */
      readonly gain?: number | AudioAutomationTrack;
      /** Stereo pan in [-1, 1] (-1 left, 0 center, +1 right), static or time-varying on the Composition clock. Defaults to 0. */
      readonly pan?: number | AudioAutomationTrack;
    }
  | {
      readonly kind: "process";
      readonly id: string;
      readonly inputs: Readonly<Record<string, string>>;
      readonly program: AudioFilterProgram;
    };

export type AudioProgram = {
  readonly domain: LocalTemporalDomain;
  readonly sampleRate: number;
  readonly channels: 1 | 2;
  readonly nodes: Readonly<Record<string, AudioProgramNode>>;
  readonly root: string;
};

export type RenderedAudio = {
  readonly resource: import("@hypit/media").MediaResource;
  readonly sampleRate: number;
  readonly channels: 1 | 2;
  readonly sampleFrames: number;
};
