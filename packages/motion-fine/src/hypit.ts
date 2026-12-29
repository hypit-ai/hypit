import { definePackage } from "@hypit/nle/sdk";
import { animationEntries } from "./animations.js";
import { cinemaEffectEntries } from "./cinema-effects.js";
import { effectEntries } from "./effects.js";
import { motionFineLocalization } from "./localization.js";
import { maskEntries } from "./masks.js";
import { styleEntries } from "./styles.js";
import { transitionEntries } from "./transitions.js";

export const hypitPackage = definePackage({
  package: "@hypit.motion/motion-fine",
  localization: motionFineLocalization,
  entries: [
    ...styleEntries,
    ...maskEntries,
    ...animationEntries,
    ...effectEntries,
    ...cinemaEffectEntries,
    ...transitionEntries,
  ],
});
