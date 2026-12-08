import { definePack } from "@hypit/nle/sdk";
import { animationEntries } from "./animations.js";
import { effectEntries } from "./effects.js";
import { motionFineLocalization } from "./localization.js";
import { styleEntries } from "./styles.js";
import { transitionEntries } from "./transitions.js";

export const hypitPackage = definePack({
  package: "@hypit/motion-fine",
  localization: motionFineLocalization,
  entries: [
    ...styleEntries,
    ...animationEntries,
    ...effectEntries,
    ...transitionEntries,
  ],
});
