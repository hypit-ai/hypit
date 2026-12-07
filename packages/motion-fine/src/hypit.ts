import { definePack } from "@hypit/nle/sdk";
import { animationEntries } from "./animations.js";
import { effectEntries } from "./effects.js";
import { styleEntries } from "./styles.js";
import { transitionEntries } from "./transitions.js";

export const hypitPackage = definePack({
  package: "@hypit/motion-fine",
  entries: [
    ...styleEntries,
    ...animationEntries,
    ...effectEntries,
    ...transitionEntries,
  ],
});
