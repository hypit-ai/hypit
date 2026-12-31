import { builtinComponents } from "@hypit/nle/pack/node";
import { fingerprintComponent, type DiscoveredProjectComponent } from "@hypit/project/node";
import type { LocalMediaToolchain } from "@hypit/render-local/media";
import { classifyPackFile, isPackMediaKind, type PackFile } from "./files.js";
import { readPackWaveform } from "./media.js";
import { mapLimit, type PackInspection } from "./validate.js";

const concurrency = 8;
type PackFingerprint = { readonly kind: "component" | "asset"; readonly name: string; readonly sha256: string };

let shippedFingerprints: Promise<ReadonlySet<string>> | undefined;

/** Fingerprints of the components that come with Hypit. Everybody has them, so finding them in two Packs says nothing. */
function builtinFingerprints(): Promise<ReadonlySet<string>> {
  shippedFingerprints ??= builtinComponents().then(async shipped => new Set((await mapLimit([...shipped.values()], concurrency, fingerprint))
    .flatMap(entry => entry ?? [])));
  return shippedFingerprints;
}

function fingerprint({ entryFile, browserEntryFile }: DiscoveredProjectComponent): Promise<string | undefined> {
  return fingerprintComponent({ entry: entryFile, ...(browserEntryFile === undefined ? {} : { browserEntry: browserEntryFile }) });
}

async function fingerprintComponents(components: readonly DiscoveredProjectComponent[]): Promise<readonly PackFingerprint[]> {
  if (components.length === 0) return [];
  const common = await builtinFingerprints();
  const hashes = await mapLimit(components, concurrency, fingerprint);
  return components.flatMap(({ componentName: name }, index): readonly PackFingerprint[] => {
    const sha256 = hashes[index];
    return sha256 === undefined || common.has(sha256) ? [] : [{ kind: "component", name, sha256 }];
  });
}

/** Only the community needs duplicate detection and audio preview peaks. Reuse the file index hashes. */
export async function communityContents(
  inspection: PackInspection, files: readonly PackFile[],
  listed: readonly { path: string; sha256: string }[], tools: LocalMediaToolchain,
) {
  const fingerprints = [...await fingerprintComponents(inspection.components)];
  for (const { path, sha256 } of listed) {
    if (!path.startsWith("assets/")) continue;
    const classified = classifyPackFile(path);
    if ("kind" in classified && isPackMediaKind(classified.kind)) {
      fingerprints.push({ kind: "asset", name: path.slice("assets/".length), sha256 });
    }
  }
  const addresses = new Map(files.map(file => [file.path, file.address]));
  const assets = await mapLimit(inspection.contents.assets, concurrency, async asset => {
    if (asset.kind !== "audio" || asset.durationSeconds === undefined) return asset;
    const waveform = await readPackWaveform(addresses.get(asset.path)!, asset.durationSeconds, tools);
    return waveform?.length ? { ...asset, waveform } : asset;
  });
  return { ...inspection.contents, assets, fingerprints, warnings: inspection.warnings };
}
