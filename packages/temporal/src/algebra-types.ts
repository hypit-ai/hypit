/** One exact temporal value on a rational time base. */
export type ExactTemporalValue = {
  readonly ticks: string;
  readonly timeBase: { readonly numerator: number; readonly denominator: number };
};

/** One finite exact local coordinate system with no sampling grid. */
export type LocalTemporalDomain = {
  readonly id: string;
  readonly duration: ExactTemporalValue;
};

export type TemporalRange = {
  readonly start: ExactTemporalValue;
  readonly end: ExactTemporalValue;
};

export type TemporalRate = {
  readonly numerator: number;
  readonly denominator: number;
};

/** One exact affine piece. Missing target ranges are gaps. */
export type TemporalAffineMapPiece = {
  readonly target: TemporalRange;
  readonly sourceAtStart: ExactTemporalValue;
  readonly rate: TemporalRate;
  readonly wrap?: TemporalRange;
  /** Side selected by a zero-rate evaluation at the held source boundary. */
  readonly holdSide?: "before" | "after";
};

/** One exact cubic source-position piece over a linearly parameterized target range. */
export type TemporalCubicMapPiece = {
  readonly target: TemporalRange;
  readonly sourceAtStart: ExactTemporalValue;
  readonly sourceControl1: ExactTemporalValue;
  readonly sourceControl2: ExactTemporalValue;
  readonly sourceAtEnd: ExactTemporalValue;
};

export type TemporalMapPiece = TemporalAffineMapPiece | TemporalCubicMapPiece;

export type TemporalMapStage = {
  readonly target: LocalTemporalDomain;
  readonly source: LocalTemporalDomain;
  readonly pieces: readonly TemporalMapPiece[];
  /** Optional positive rational step rate (Hz) quantizing target time before piecewise evaluation. */
  readonly posterize?: TemporalRate;
};

/** A composed target-to-source relation. */
export type TemporalMap = {
  readonly stages: readonly TemporalMapStage[];
};
