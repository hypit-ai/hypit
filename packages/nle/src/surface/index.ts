export type * from "./parameter-description.js";
export type { NleAnimationAuthoring, NleAnimationProperty } from "./animation-authoring.js";
export type * from "./types.js";
export type * from "./draft-types.js";
export { evaluateShapePreservingCurve } from "./curve.js";
export {
  NleEditingSurface,
  NleEditingSurfaceRevisionConflict,
  openNleEditingSurface,
  type NleEditingSurfaceOptions,
} from "./surface.js";
export {
  collectNleLockableTrackIds,
  mergeNleTimelineItemObservations,
  orderNleTimelineRows,
  projectNleTimeline,
  resolveEffectiveLockedTracks,
  resolveNleItemAppearance,
  type NleOrderedTimelineRow,
} from "./projection.js";
export {
  createNleAuthoringContribution,
  createNleAuthoringHost,
  nleAuthoringContributionKind,
  type NleAuthoringContribution,
  type NleAuthoringHost,
  createNleComponentAuthoringContext,
  type NleComponentAuthoring,
  type NleComponentAuthoringContext,
  type NleOperatorParameterAuthoring,
  type NleProcessAuthoringContext,
  type NleProcessAddress,
  type NleTransitionAuthoring,
  type NleTransitionAuthoringContext,
} from "./authoring.js";
export {
  allNleTimelineAffordances,
  resolveNleTimelineItemCapabilities,
} from "./capabilities.js";
export {
  createNleComponentDefinitions,
  resolveNleComponentDefinitions,
  nleComponentDefinitionKind,
  type NleComponentDefinition,
  type NleComponentDefinitionContribution,
  type NleComponentDefinitions,
} from "./component-definition.js";
export {
  allNleCanvasAffordances,
  assertNleSpatialEditAllowed,
  projectNleCanvas,
  resolveNleSpatialItemCapabilities,
} from "./canvas.js";
export {
  createNleInspectorPresentationContribution,
  createNleInspectorPresentationHost,
  nleInspectorPresentationContributionKind,
  type NleAnimatablePathDeclaration,
  type NleInspectorBusInputDeclaration,
  type NleInspectorPictureInputDeclaration,
  type NleInspectorComponentPresentation,
  type NleInspectorOperatorPresentation,
  type NleInspectorReconstructionPresentation,
  type NleInspectorTransitionPresentation,
  type NleInspectorPresentationContribution,
  type NleInspectorPresentationHost,
  type NleInspectorText,
} from "./inspector.js";
export type * from "./projection-types.js";
export {
  isTimelineBracketRowKind,
  nleAudioInspectorSections,
  nlePictureInspectorSections,
  nlePictureProcessMaskSection,
  nlePictureProcessMaskSectionPrefix,
  timelineBracketCloseId,
} from "./projection-types.js";
