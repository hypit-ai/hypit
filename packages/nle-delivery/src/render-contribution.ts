import type { AudioFilterProgram } from "@hypit/audio-program";
import type { HtmlComponentFrameSize, HtmlPictureReconstruction, HtmlVisual } from "@hypit/html-program";
import type { ResolvedMedia } from "@hypit/media";
import type {
  NleAdjustItem, NleComponentItem, NleComposition, NleMediaReference,
  NlePictureRect, NlePresentItem, NleProcess, NleProject, NlePictureReconstruction, NleTrack, NleTransition,
} from "@hypit/nle";
import type { ExactTemporalValue } from "@hypit/temporal/algebra";
import type { ResolveNleTextFont } from "./text.js";

export type NleRenderContext = {
  readonly project: NleProject;
  readonly composition: NleComposition;
  readonly track: NleTrack;
};

export type NleComponentRenderContext = NleRenderContext & {
  readonly item: NleComponentItem;
  /** Finite Source extent requested for this compilation of the occurrence. */
  readonly requestedSourceDuration: ExactTemporalValue;
  /** Item frame at the authored start, in Composition pixels before placement. */
  readonly space: { readonly frame: HtmlComponentFrameSize };
  /** Invocation-local resources resolved by the Host from the Item's persistent Media references. */
  readonly media: Readonly<Record<string, ResolvedMedia>>;
  /** Resolve one authored font source within this Project compilation. */
  readonly resolveTextFont: ResolveNleTextFont;
};

export type NlePictureReconstructionContext = NleRenderContext & {
  readonly item: NlePresentItem;
};

export type NleProcessRenderContext = NleRenderContext & {
  readonly process: NleProcess;
  /** Closed value resolved from the process's inline or Project-owned binding. */
  readonly parameters: Readonly<Record<string, unknown>>;
  readonly scope:
    | { readonly kind: "occurrence"; readonly item: NlePresentItem }
    | { readonly kind: "adjust"; readonly item: NleAdjustItem };
  /** Stable package Control extent required by the persisted control-time relation. */
  readonly controlDuration: ExactTemporalValue;
};

export type NleTransitionRenderContext = NleRenderContext & {
  readonly outgoing: NlePresentItem;
  readonly incoming: NlePresentItem;
  readonly domain: import("@hypit/temporal/algebra").LocalTemporalDomain;
};

export type NleComponentPicture = {
  /** Intrinsic pictures size their unstretched, in-flow HTML before any frame effects. */
  readonly region: NlePictureRect | "intrinsic";
  readonly visual: HtmlVisual;
};

export type NlePictureEffect = {
  readonly visual: HtmlVisual;
  readonly controls?: readonly string[];
};

export type NlePictureProcessEffect = NlePictureEffect | {
  readonly rgbTransfer: Omit<import("@hypit/html-program").HtmlRgbTransfer, "lut"> & {
    readonly lut?: { readonly path: string; readonly amount: number };
  };
};

export type NleAudioEffect = {
  readonly filter: AudioFilterProgram["filter"];
  readonly controls?: readonly string[];
};

type RenderImplementation<Value, Context, Output> = {
  readonly symbol: string;
  render(value: Value, context: Context): Output;
};

export const nleRenderContributionKind = "hypit.nle-render";

export type NleRenderContribution = {
  readonly components?: readonly RenderImplementation<NleComponentItem, NleComponentRenderContext, NleComponentPicture>[];
  readonly pictureProcesses?: readonly RenderImplementation<NleProcess, NleProcessRenderContext, NlePictureProcessEffect>[];
  readonly audioProcesses?: readonly RenderImplementation<NleProcess, NleProcessRenderContext, NleAudioEffect>[];
  readonly transitions?: readonly RenderImplementation<NleTransition, NleTransitionRenderContext, NlePictureEffect>[];
  readonly pictureReconstructions?: readonly RenderImplementation<
    NlePictureReconstruction, NlePictureReconstructionContext, HtmlPictureReconstruction
  >[];
};

export type SelectedNleRenderContribution = { readonly package: string; readonly value: NleRenderContribution };

export type ResolveNleMedia = (reference: NleMediaReference) => ResolvedMedia;
