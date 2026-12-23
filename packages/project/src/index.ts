export type * from "./types.js";
export {
  defaultProjectWorkspaceMode,
  projectCanvasFile,
  projectCommentsFile,
  projectManifestFormat,
  projectTimelineFile,
} from "./types.js";
export * from "./errors.js";
export {
  assertNpmPackageName,
  assertProjectIdentity,
  assertProjectManifest,
  createProjectManifest,
  isLocalComponentPackage,
  parseProjectManifest,
  sealProjectManifest,
  serializeProjectManifest,
} from "./manifest.js";
export { ProjectLibraryPackageConflictError } from "./components.js";
export type {
  AdoptLibraryPackageRequest,
  AdoptLibraryPackageResult,
  ProjectComponentChange,
  ProjectComponentDiagnostic,
  ProjectComponentListener,
  ProjectComponentService,
  ProjectComponentSourceKind,
  ProjectLocalComponentRecord,
} from "./components.js";
export {
  ProjectPackageEnvironment,
  createProjectPackageEnvironment,
  defineHypitPackage,
  type ProjectPackageCatalogResolution,
  type ProjectPackageContributionResolution,
} from "./package-environment.js";
export {
  ProjectDocumentRegistry,
  assertProjectRelativePath,
  type OpenProjectDocumentObservation,
  type ProjectDocumentLease,
  type ProjectOwnerProvider,
} from "./document-registry.js";
export {
  ProjectHost,
  openProjectHost,
  type OpenProjectHostOptions,
  type ProjectCanonicalFileObserver,
  type ProjectHostContext,
  type ProjectHostEvent,
  type ProjectHostEventListener,
  type ProjectHostProjection,
  type ProjectExecutionDiscovery,
} from "./host.js";
export {
  ProjectResourceGateway,
  openProjectResourceGateway,
  type ProjectHostResource,
  type ProjectHostResourceResolution,
} from "./resources.js";

export {
  parseCasBlobMap,
  type CasBlobEntry,
  type CasBlobMap,
} from "./cas-blobs.js";
export { ProjectFileReads, type ProjectFile, type ProjectFiles } from "./files.js";

export { genericFontFamilies, projectFontExtensions, readProjectFontSource, type ProjectFontEntry, type ProjectFontSource } from "./fonts.js";
export {
  formatLocalizedMessage,
  isLocalizedMessageRef,
  isValidLocaleTag,
  localeMetadata,
  msg,
  negotiateLocale,
  normalizeLocaleTag,
  parseLocalePreference,
  resolveDictionaryMessage,
  resolveLocalizedLabel,
  resolveLocalizedText,
  resolvePackageMessage,
  resolveSupportedLocale,
  selectPluralMessage,
  supportedLocales,
  type LocaleMetadata,
  type LocalePreference,
  type LocalizedLabel,
  type LocalizedMessageRef,
  type LocalizedText,
  type SupportedLocale,
} from "./localization.js";
