/** NLE owns the structural contract. Studio supplies session context and the CLI projects input syntax. */
import { Type as T, type Static, type TSchema } from "typebox";
import { animateTarget, animationOperations, keyframe, numberTrack, path } from "./operations/animation.js";
import { controlTime, destination, id, ids, input, reconstruction, sourceWindow, time, timeMapping } from "./operations/fields.js";
import { mixOperations, transitionOperations } from "./operations/mix.js";
import { mask, motionBlur, pictureFrame, pictureFramePatch, pictureInput, pictureOperations, pictureTransform, pictureTransformPatch } from "./operations/picture.js";
import { freezeOperation, placementOperations } from "./operations/placement.js";
import { processMaterializeTarget, processOperations, processTarget } from "./operations/process.js";
import { stackTransform, stackTransformPatch, structureOperations } from "./operations/structure.js";
import { replacementOperations, timelineOperations } from "./operations/timeline.js";

export const nleInputTypes = {
  NleKeyframe: keyframe, NleAnimatedPath: path,
  NlePictureFrame: pictureFrame, NlePictureFramePatch: pictureFramePatch,
  NlePictureTransform: pictureTransform, NlePictureTransformPatch: pictureTransformPatch,
  NlePictureStackTransform: stackTransform, NlePictureStackTransformPatch: stackTransformPatch,
  NlePictureMotionBlur: motionBlur, NleStudioDropDestination: destination,
  NleTimeMapping: timeMapping, NleCompositionSourceWindow: sourceWindow, NlePictureReconstruction: reconstruction,
  NlePictureInput: pictureInput, NleProcessControlTime: controlTime, NleEffectMask: mask, NleStudioAnimateTarget: animateTarget,
  NleStudioProcessTarget: processTarget, NleStudioProcessMaterializeTarget: processMaterializeTarget,
  NleNumberAnimatedTrack: numberTrack,
};

type Definitions = typeof timelineOperations & typeof freezeOperation & typeof replacementOperations & typeof placementOperations
  & typeof animationOperations & typeof pictureOperations & typeof processOperations & typeof transitionOperations
  & typeof mixOperations & typeof structureOperations;

export const nleOperationDefinitions: Definitions = {
  ...timelineOperations, ...freezeOperation, ...replacementOperations, ...placementOperations,
  ...animationOperations, ...pictureOperations, ...processOperations, ...transitionOperations,
  ...mixOperations, ...structureOperations,
};

export type DefinedKind = keyof Definitions;
type ReadonlyInput<V> = V extends object ? { readonly [K in keyof V]: ReadonlyInput<V[K]> } : V;
export type DefinedOperation<K extends DefinedKind = DefinedKind> = ReadonlyInput<Static<Definitions[K]["input"]>>;
export type DefinedResult<K extends DefinedKind> = ReadonlyInput<Static<Exclude<Definitions[K]["result"], null>>>;
export type NlePictureFramePatch = ReadonlyInput<Static<typeof pictureFramePatch>>;
export type NlePictureTransformPatch = ReadonlyInput<Static<typeof pictureTransformPatch>>;
export type NlePictureStackTransformPatch = ReadonlyInput<Static<typeof stackTransformPatch>>;
export function definedKind(value: unknown): value is DefinedKind {
  return typeof value === "string" && Object.hasOwn(nleOperationDefinitions, value);
}

export const sessionInputs = {
  "track-lock.set": input("track-lock.set", { track: id, locked: T.Boolean() }),
  "track-layout-link.set": input("track-layout-link.set", { track: id, linked: T.Boolean() }),
  "clipboard.copy": input("clipboard.copy", { items: ids }),
  "clipboard.cut": input("clipboard.cut", { items: ids }),
  "clipboard.paste": input("clipboard.paste", { at: time }),
  "composition.enter": input("composition.enter", { item: id, at: time }),
  "composition.return": input("composition.return", {}),
};
export type SessionOperation = ReadonlyInput<Static<(typeof sessionInputs)[keyof typeof sessionInputs]>>;
export function isNleSessionOnlyKind(value: unknown): value is keyof typeof sessionInputs {
  return typeof value === "string" && Object.hasOwn(sessionInputs, value);
}

/** Select the discriminated branch before validation so errors name the exact field. */
export function operationInput(kind: DefinedKind, value: Readonly<Record<string, unknown>>): TSchema {
  switch (kind) {
    case "track.create": {
      const variants = nleOperationDefinitions[kind].input.anyOf;
      const selected = variants.find(variant => variant.properties.trackKind.const === value.trackKind);
      return selected ?? T.Object({ trackKind: T.Enum(variants.map(variant => variant.properties.trackKind.const)) });
    }
    case "picture-container.create": {
      const variants = nleOperationDefinitions[kind].input.anyOf;
      const selected = variants.find(variant => variant.properties.containerKind.const === value.containerKind);
      return selected ?? T.Object({ containerKind: T.Enum(variants.map(variant => variant.properties.containerKind.const)) });
    }
    case "process.materialize": {
      const target = (value.target as { kind?: unknown } | null)?.kind;
      const variants = processMaterializeTarget.anyOf;
      const selected = variants.find(variant => variant.properties.kind.const === target);
      return T.Object({
        ...nleOperationDefinitions[kind].input.properties,
        target: selected ?? T.Object({ kind: T.Enum(variants.map(variant => variant.properties.kind.const)) }),
      }, { additionalProperties: false });
    }
    case "process.update":
    case "process.move":
    case "process.remove": {
      const target = (value.target as { kind?: unknown } | null)?.kind;
      const variants = processTarget.anyOf;
      const selected = variants.find(variant => variant.properties.kind.const === target);
      return T.Object({
        ...nleOperationDefinitions[kind].input.properties,
        target: selected ?? T.Object({ kind: T.Enum(variants.map(variant => variant.properties.kind.const)) }),
      }, { additionalProperties: false });
    }
    case "animate.set":
    case "animate.remove": {
      const target = (value.target as { kind?: unknown } | null)?.kind;
      const variants = animateTarget.anyOf;
      const selected = variants.find(variant => variant.properties.kind.const === target);
      return T.Object({
        ...nleOperationDefinitions[kind].input.properties,
        target: selected ?? T.Object({ kind: T.Enum(variants.map(variant => variant.properties.kind.const)) }),
      }, { additionalProperties: false });
    }
    case "transition.materialize":
    case "crossfade.add": return nleOperationDefinitions[kind].input.anyOf["items" in value ? 0 : 1];
    case "process.timing": return nleOperationDefinitions[kind].input.anyOf[value.edge === "mapping" ? 1 : 0];
    default: return nleOperationDefinitions[kind].input;
  }
}
