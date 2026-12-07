import { createMarkupSurfaceFacet } from "@hypit/hypit/markup";
import { createAdmissionPackageFacet } from "@hypit/hypit/admission";
import { createProducerPackageFacet } from "@hypit/hypit/producer";
import { happywanComponent, happywanDefinition, happywanManifest, happywanModuleRef, happywanMarkupSurfaces } from "./index.js";
import {
  decodeHappyWanFrameVideoSurface,
  decodeHappyWanReferenceVideoSurface,
  decodeHappyWanTextVideoSurface,
} from "./surface.js";

export const hypitPackage = {
  format: "hypit.package@1" as const,
  modules: [{ manifest: happywanManifest }],
  facets: [
    createProducerPackageFacet(happywanComponent),
    createAdmissionPackageFacet(happywanComponent),
    happywanDefinition.facet,
    createMarkupSurfaceFacet({
      module: happywanModuleRef,
      declaration: happywanMarkupSurfaces.find((item) => item.name === "text-video")!,
      handler: decodeHappyWanTextVideoSurface,
    }),
    createMarkupSurfaceFacet({
      module: happywanModuleRef,
      declaration: happywanMarkupSurfaces.find((item) => item.name === "frame-video")!,
      handler: decodeHappyWanFrameVideoSurface,
    }),
    createMarkupSurfaceFacet({
      module: happywanModuleRef,
      declaration: happywanMarkupSurfaces.find((item) => item.name === "reference-video")!,
      handler: decodeHappyWanReferenceVideoSurface,
    }),
  ],
};
export default hypitPackage;
