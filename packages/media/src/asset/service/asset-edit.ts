import {
  normalizeAssetEntryName,
  normalizeAssetFolderPath,
  readProjectMediaAssetReinterpretPatch,
  verifyMediaAssetReference,
  verifyProjectAssetReference,
  type MediaAssetReference,
  type ProjectAssetReference,
  type ProjectMediaAssetReinterpretPatch,
} from "../index.js";

export { readProjectMediaAssetReinterpretPatch, type ProjectMediaAssetReinterpretPatch };

export type ProjectAssetChange =
  | { readonly kind: "asset.rename"; readonly asset: ProjectAssetReference; readonly name: string }
  | { readonly kind: "asset.move"; readonly asset: ProjectAssetReference; readonly folder: string | null }
  | { readonly kind: "asset.reinterpret"; readonly asset: MediaAssetReference; readonly patch: ProjectMediaAssetReinterpretPatch }
  | { readonly kind: "asset.remove"; readonly asset: ProjectAssetReference }
  | { readonly kind: "folder.create"; readonly parent: string | null; readonly name: string }
  | { readonly kind: "folder.rename"; readonly folder: string; readonly name: string }
  | { readonly kind: "folder.move"; readonly folder: string; readonly parent: string | null }
  | { readonly kind: "folder.remove"; readonly folder: string };

export type ProjectAssetEdit = ProjectAssetChange & { readonly expectedGeneration: number };

function nullableFolder(value: unknown, subject: string): string | null {
  return value === null ? null : normalizeAssetFolderPath(value, subject);
}

function assertExactFields(value: Record<string, unknown>, keys: readonly string[], subject: string): void {
  if (Object.keys(value).length !== keys.length || keys.some(key => !Object.hasOwn(value, key))) {
    throw new Error(`${subject} must contain ${keys.join(", ")}.`);
  }
}

export function readProjectAssetEdit(value: unknown): ProjectAssetEdit {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Project Asset edit must be an object.");
  }
  const request = value as Record<string, unknown>;
  const kind = request.kind;
  const expectedGeneration = request.expectedGeneration;
  if (typeof expectedGeneration !== "number" || !Number.isSafeInteger(expectedGeneration) || expectedGeneration < 0) {
    throw new Error("Project Asset edit requires a non-negative integer expectedGeneration.");
  }
  switch (kind) {
    case "asset.rename": {
      assertExactFields(request, ["kind", "expectedGeneration", "asset", "name"], "Project Asset rename edit");
      verifyProjectAssetReference(request.asset);
      return {
        kind,
        expectedGeneration,
        asset: request.asset,
        name: normalizeAssetEntryName(request.name, "Asset filename"),
      };
    }
    case "asset.move": {
      assertExactFields(request, ["kind", "expectedGeneration", "asset", "folder"], "Project Asset move edit");
      verifyProjectAssetReference(request.asset);
      return {
        kind,
        expectedGeneration,
        asset: request.asset,
        folder: nullableFolder(request.folder, "Destination folder"),
      };
    }
    case "asset.reinterpret": {
      assertExactFields(request, ["kind", "expectedGeneration", "asset", "patch"], "Project Asset reinterpret edit");
      verifyMediaAssetReference(request.asset);
      return {
        kind,
        expectedGeneration,
        asset: request.asset,
        patch: readProjectMediaAssetReinterpretPatch(request.patch),
      };
    }
    case "asset.remove": {
      assertExactFields(request, ["kind", "expectedGeneration", "asset"], "Project Asset remove edit");
      verifyProjectAssetReference(request.asset);
      return { kind, expectedGeneration, asset: request.asset };
    }
    case "folder.create": {
      assertExactFields(request, ["kind", "expectedGeneration", "parent", "name"], "Project Asset folder create edit");
      return {
        kind,
        expectedGeneration,
        parent: nullableFolder(request.parent, "Parent folder"),
        name: normalizeAssetEntryName(request.name, "Asset folder name"),
      };
    }
    case "folder.rename": {
      assertExactFields(request, ["kind", "expectedGeneration", "folder", "name"], "Project Asset folder rename edit");
      return {
        kind,
        expectedGeneration,
        folder: normalizeAssetFolderPath(request.folder, "Asset folder"),
        name: normalizeAssetEntryName(request.name, "Asset folder name"),
      };
    }
    case "folder.move": {
      assertExactFields(request, ["kind", "expectedGeneration", "folder", "parent"], "Project Asset folder move edit");
      return {
        kind,
        expectedGeneration,
        folder: normalizeAssetFolderPath(request.folder, "Asset folder"),
        parent: nullableFolder(request.parent, "Destination parent folder"),
      };
    }
    case "folder.remove": {
      assertExactFields(request, ["kind", "expectedGeneration", "folder"], "Project Asset folder remove edit");
      return {
        kind,
        expectedGeneration,
        folder: normalizeAssetFolderPath(request.folder, "Asset folder"),
      };
    }
    default:
      throw new Error("Project Asset edit kind is invalid.");
  }
}

export class ProjectMediaAssetRevisionConflict extends Error {
  readonly category = "conflict";
  readonly code = "media-catalog-changed";
  constructor(expected: number, actual: number) {
    super(`Project Asset Catalog changed: expected generation ${expected}, found ${actual}.`);
    this.name = "ProjectMediaAssetRevisionConflict";
  }
}
