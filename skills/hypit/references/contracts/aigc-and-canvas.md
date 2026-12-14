# AIGC Execution & Canvas Recipes

AIGC image/video/speech/music/SFX generation, video matting, and audio transcription run through
`@hypit/execution` (embedded in `ApplicationHost` by default). Every completed job closes as an
immutable **Publication**, and enters a project only through explicit **Adoption** into `assets/`.

---

## 1. Auth, Environments, Defaults & Live Capability Catalog

Always inspect live availability before picking a model or composing a request:

```sh
hypit auth status [--json]                                       # Auth state + Hypit account profile & credit balance
hypit execution environments [--json]                            # Connected Execution Environments (for --environment <id>)
hypit execution defaults [--protocol <id>] [--json]              # Saved user preferences, official defaults & effective resolution
hypit execution doctor [vendor/model] [--json]                   # Credential & catalog health diagnostics
hypit execution capabilities [--protocol <id>] [--json]          # Compact table (or full JSON) of live models & modes
hypit execution capabilities <vendor/model> [--json]             # Single model's endpoints, restrictions, fields & constraints
```

Users manage persistent per-protocol Agent preferences via Studio (`Settings → Models`) or CLI
(shared across projects in `<HYPIT_DATA_ROOT>/application/settings.json`):

```sh
hypit execution defaults --set image-generation.v1=openai/gpt-image-2
hypit execution defaults --clear image-generation.v1
```

If `auth status` is `disconnected` or `reconnect`, inform the user and initiate sign-in with
`hypit auth login` (or direct them to `/settings` in Studio):
- **Agent interactive login flow:** `hypit auth login [--no-open]` prints
  `Open this URL to authorize Hypit:\n<url>` to **stderr**, launches the browser unless `--no-open`
  is passed, and waits for either the local callback **or** a pasted `<code>#<state>` proof on
  **stdin**. Run it as a background/interactive command so you can send the URL to the user and keep
  stdin open if needed. On headless/SSH machines where localhost callbacks cannot reach the host,
  pass `--manual --no-open`, send the printed URL to the user, and pipe their returned
  `<code>#<state>` to the waiting process's stdin (closing stdin empty fails immediately).
- Only change saved global defaults (`--set` / `--clear`) when the user explicitly asks to change
  their standing preference.

### Bringing Your Own API or Local Model Service

HypiHub is the recommended integrated default (one sign-in covering all 7 protocols, live quotes,
balance tracking, and native Canvas integration). If the user explicitly prefers their own vendor
API key (e.g. direct OpenAI, Gemini, Kling, Fal) or a local deployment (e.g. ComfyUI, local speech
or alignment server):
- **Never pass third-party vendor keys into HypiHub** and never echo or hardcode raw secrets in
  logs, prompts, or project files.
- Call the user's chosen API or local service from an external script (e.g. `comfy-cli` / HTTP API)
  and adopt the clean outputs explicitly into the project via `hypit asset import` (or implement a
  custom `@hypit/execution` Provider if repeated Canvas integration is requested).

### Seven Standard Protocols (`@hypit/execution/protocol`)

- **Generative (offered in both Execution and Canvas)**:
  - `image-generation.v1` — `mode`: `text` | `edit`; outputs `image`
  - `video-generation.v1` — `mode`: `text` | `frames` | `references` | `edit` | `extend`; outputs `video`
  - `speech-generation.v1` — unified speech & voice: `mode`: `voice` (TTS) | `design` (voice design from description or reference image) | `clone` (voice cloning from audio references); outputs `audio`
  - `music-generation.v1` — `mode`: `text` | `cover`; outputs `audio`
  - `sound-effect.v1` — sound effects from `prompt` (+ `duration`, `loop`, `format`); outputs `audio`
- **Processing & Analysis (Execution only — stay outside Canvas)**:
  - `video-matting.v1` — foreground/alpha matte extraction (`source` video); outputs `video`
  - `transcription.v1` — word-timed JSON transcript (`audio`, optional `language`, `diarization`); outputs `transcript` JSON

Exact allowed `mode` values, `choices`, `resolution`, `duration`, `aspectRatio`, and reference
limits come from `hypit execution capabilities <vendor/model>` (including active Endpoint
`restrictions`). Never guess a field name or assume a model supports every protocol mode.

---

## 2. Model Selection & Money Policy

### Four-Step Model Resolution

1. **Honor explicit per-task choice first.** If the user named a specific model for this task or
   shot, use it for this task only — do **not** modify saved global `defaultModels` unless asked.
2. **Resolve local defaults.** Otherwise run `hypit execution defaults --protocol <p> --json` and
   read `effectiveDefaults[p]`:
   - `source: "preference"` — user's saved choice; use directly without stopping to ask which model
     to pick.
   - `source: "official"` — official protocol default from `cdn.hypit.ai/models/v1`. If
     `invalidPreference: true` is also set (the previously saved model is retired or no longer in
     the catalog), explicitly tell the user that `saved` is unavailable and that you are proceeding
     with the official default `model` (mentioning they can update or clear it via
     `hypit execution defaults --set|--clear` or Studio `Settings → Models`).
   - `source: "none"` — no active default; inspect `hypit execution capabilities --protocol <p>`.
3. **Verify mode, parameters & endpoint support.** Run `hypit execution capabilities <model>` to
   confirm the resolved model is `active`, supports the required `mode` and fields (for example,
   video `edit`/`extend`, transparent PNG `background`, voice `clone`/`design`, or reference count
   limits), and is not blocked by Endpoint `restrictions` or `unavailable` support. If the default
   cannot satisfy the needed mode/capability, inspect `hypit execution capabilities --protocol <p>`,
   pick an active candidate that does, and clearly state why you deviated from the default.
4. **Quote before every paid submission.** Check `hypit auth status` (connection + account balance)
   and run `hypit execution quote` (direct path) or `hypit canvas quote` (Canvas path).

### Explicit Quote States (Never Conflate)

| Quote state | Meaning | Permitted action |
| --- | --- | --- |
| `estimate` / `rates` (`billing: "host"`) | Executable account quote for the signed-in Hypit account (includes `binding`; Canvas also issues `quoteId`) | Authorized to submit if within Money policy; pass `--if-binding <binding>` or `--if-quote <quoteId>` |
| `external` (`billing: "provider"`) | Executable via a provider-billed channel outside Hypit host credits (includes `binding`) | Authorized if user expects this provider channel; pass `--if-binding` / `--if-quote` |
| `unavailable` (`action: "sign-in"`, optional `reference`) | Signed out / reconnect required. Optional `reference` is a **public reference price** (`provider`, `freshness: "live"\|"cached"`, `updatedAt`), **never** an account price | **Never submit.** Clearly label any shown `reference` as a public reference price with source/freshness and guide `hypit auth login` |
| `unavailable` (other `reason`) | Offline, unsupported operation/spec, or account/offering restriction | **Never submit.** Report exact `reason` and propose a supported mode, resolution, or alternate model |

### Inform Without Blocking vs. Pause & Ask

- **Inform clearly and proceed immediately** when all of the following hold:
  - auth is connected (and visible account `credits` cover the quote);
  - the user's commission clearly calls for the generation, transcription, or matting;
  - the chosen model follows the resolution order above (explicit choice, saved preference, official
    default, or a comparable substitute required by `mode`); and
  - the quantity/duration is normal for the requested piece.
  Tell the user in one concise line: **model, mode, billing channel (`host`/`provider`),
  quantity/duration, and quoted cost** — then submit without waiting for confirmation.
- **Pause and ask the user** before submitting whenever:
  1. auth is missing or needs reconnect, or `quote` returns `unavailable`;
  2. `auth status` shows account balance is insufficient or too tight for the planned batch;
  3. the default cannot fulfill the mode and you must switch to a **significantly pricier** model,
     or the work needs an unusually large batch / long total duration / repeated re-rolling;
  4. the user stated an explicit budget cap or pre-spend approval rule; or
  5. the quoted `billing` channel (`host` vs `provider`) differs from what the user expects.
- **Guard every submission against drift:** pass `--if-binding <binding>` to `execution submit` and
  `--if-revision <rev> --if-quote <quoteId>` to `canvas invoke`. If submission is rejected because
  the account, pricing, or catalog binding changed (exit code `7` / conflict), re-run `quote` and
  re-check before retrying.

---

## 3. Direct Execution (`hypit execution`)

Use direct Execution for standalone assets, transcription (`transcription.v1`), video matting
(`video-matting.v1`), or scripted parallel batches that do not need a visual recipe board. Keep
orchestration (parallelism, loops, retries) in shell or Node rather than expecting a macro command.

### Passing Media Inputs (`--resources`)

Reference files are bound by name in `--resources <file>` (paths resolve relative to the resources
JSON file, or `cwd` when reading from `-`):

```json
// request.json
{
  "mode": "frames",
  "prompt": "Slow dolly forward across the misty harbor at dawn",
  "duration": 5,
  "firstFrame": { "resource": "opening" }
}
```

```json
// resources.json
{
  "opening": { "path": "./assets/opening/opening.png", "mediaType": "image/png" }
}
```

For `audio` or `video` inputs where duration affects billing (such as `transcription.v1` or
`video-matting.v1`), include `"durationSeconds": 12.4` in the resource entry so `quote` computes an
exact estimate.

### Atomic Lifecycle: Quote → Submit → Wait → Publication → Resource → Adopt

```sh
# 1. Quote and capture executable binding (non-zero exit when unavailable)
hypit execution quote bytedance/seedance-2.5-flash \
  --input request.json --resources resources.json --json

# 2. Submit with anti-drift binding lock (returns { environment, invocation })
hypit execution submit bytedance/seedance-2.5-flash \
  --input request.json --resources resources.json \
  --if-binding "<binding-from-quote>" [--invocation-id <uuid>] --json

# 3. Wait over SSE until terminal phase (complete | failed | cancelled)
hypit execution wait <invocation-id> --json

# 4. Inspect closed Publication outputs and resource names (e.g. output "video", resource "video-1")
hypit execution publication <invocation-id> --json

# 5. Extract resource to a scratch path (never write raw AV straight into assets/!)
hypit execution resource <invocation-id> \
  --output video --resource video-1 --to .hypit/scratch/harbor.mp4

# 6. Explicitly adopt AV media into assets/ (creates assets/shots/harbor/harbor.media.json), then clean scratch
hypit asset import .hypit/scratch/harbor.mp4 --to assets/shots/harbor --name "Harbor Dawn"
rm -f .hypit/scratch/harbor.mp4
```

- **Explicit adoption seam:** `hypit execution resource` writes raw bytes only. For audiovisual
  media (`video`, `image`, `audio`), always extract to a temporary/scratch file first and adopt via
  `hypit asset import` so `ProjectAssetService` probes metadata and writes `.media.json`. For
  `transcription.v1` JSON (`--output transcript --resource transcript`), you can save to a scratch
  path (e.g. `.hypit/scratch/voice-transcript.json`) or adopt as a `data` asset if the project needs
  to keep it under `assets/`.
- **Durable recovery:** every Invocation checkpoints its receipt under
  `<HYPIT_DATA_ROOT>/execution/hypihub/`. Closing a terminal or detaching from `wait` does **not**
  cancel remote work — resume with `hypit execution inspect <id>`, `wait <id>`, `publication <id>`,
  or cancel explicitly with `hypit execution cancel <id>` instead of double-submitting.

---

## 4. Canvas Recipe Graphs (`canvas.json`)

Use `canvas.json` when multi-shot dependencies matter (character portraits feeding multiple shots,
first/last frame chains, prompt iterations) or when the user wants to inspect, tweak, and re-roll
recipes visually in Studio (`/projects/:projectId/canvas`).

### Inspect & Discover

Canonical `canvas.json` initializes lazily on first use (all `canvas` commands operate on the
project's canonical `canvas.json`; pass `--project <directory>` when outside the project root):

```sh
hypit canvas inspect --json                           # Current revision, nodes, layout, results
hypit canvas catalog --json                           # Available Canvas models, restrictions & project media
hypit canvas apply --schema [filter]                  # Self-describing semantic CanvasStudioOperation schema
hypit canvas node <node-id> --json                    # Evaluated fields, target endpoint & node issues
hypit canvas history <node-id> --json                 # Attached Invocations & selectable Publications
hypit canvas undo|redo [--steps <n>] --json           # Undo/redo recent CLI canvas edits
hypit open --mode canvas                              # Open canonical Canvas in Hypit Studio
```

### Edit via Semantic Operations (`canvas apply`, `undo`, `redo`)

`canvas apply --input <ops.json|-> [--if-revision <rev>]` executes one or more semantic
`CanvasStudioOperation` entries atomically through the Canvas Product Session (accepts a single
operation object, an array of operations, or `{ expectedRevision?, operations: [...] }`; backend
allocates node IDs on `node.create` / `node.create-batch` / `node.duplicate` and returns them in
`ids` and `steps`):

```json
{
  "expectedRevision": "<revision-from-canvas-inspect>",
  "operations": [
    {
      "kind": "node.create",
      "node": {
        "kind": "recipe",
        "name": "Hero Portrait",
        "media": "image",
        "model": "google/nano-banana-2",
        "mode": "text"
      },
      "placement": { "x": 120, "y": 120 }
    }
  ]
}
```

Then configure inputs or wire follow-up nodes with the allocated node ID (or use `connect` inline
inside `node.create` to create + wire in one atomic step):

```json
{
  "operations": [
    { "kind": "input.set-value", "node": "<portrait-id>", "input": "prompt", "value": "..." },
    { "kind": "input.set-value", "node": "<portrait-id>", "input": "aspectRatio", "value": "9:16" },
    {
      "kind": "node.create",
      "node": {
        "kind": "recipe",
        "name": "Opening Shot",
        "media": "video",
        "model": "bytedance/seedance-2.5-flash",
        "mode": "frames"
      },
      "placement": { "x": 540, "y": 120 },
      "connect": { "source": "<portrait-id>", "sourceHandle": "image", "targetHandle": "firstFrame" }
    }
  ]
}
```

Supported semantic `CanvasStudioOperation` kinds (17 total — query `hypit canvas apply --schema` for exact fields):
- **Nodes**: `node.create`, `node.create-batch`, `node.duplicate`, `node.remove`, `node.rename`, `node.set-model`, `node.set-media`.
- **Layout**: `node.move-batch`, `node.resize`.
- **Wiring**: `wire.connect`, `wire.disconnect`.
- **Inputs**: `input.set-value` (literal JSON value, or omit `value` to clear), `input.set-resource` (`set` / `append` / `replace-all` / `remove` / `reorder` / `clear` with `{ media: { path } }` or `{ from: { node, output } }`, auto-clamping model `maxSum` partner fields).
- **Results**: `result.select`, `result.follow`, `result.detach`, `result.clear`.

Use `hypit canvas undo [--steps <n>]` / `hypit canvas redo [--steps <n>]` to step back/forward across CLI edits (backed by the Host's retained `"cli"` history key).

### Quote → Invoke → Wait → Adopt

```sh
# 1. Quote node (prints price/reference provenance; exits non-zero if no executable quoteId)
hypit canvas quote hero-portrait --json

# 2. Invoke with both revision lock and quote lock
hypit canvas invoke hero-portrait \
  --if-revision "<revision-from-quote>" \
  --if-quote "<quoteId-from-quote>" [--invocation-id <uuid>] --json

# 3. Wait for Execution completion and Canvas owner write-back
hypit canvas wait hero-portrait --json

# 4. Explicitly adopt the node's selected output into project assets/
hypit canvas adopt hero-portrait --to assets/portraits/hero --name "Hero Portrait" --json
```

- Pass `--input <selection.json|->` to `canvas adopt` when adopting a non-current run from
  `canvas history <node-id>`.
- Pass `--invocation-id <environment>/<invocation>` (or `--environment <id>`) to `canvas wait` /
  `canvas cancel` when targeting a specific attached run.
- Once adopted, the `.media.json` reference is an ordinary project Media Asset ready for
  `timeline.svml`.

---

## 5. Model Catalog Distribution & Local Descriptors

Official neutral model descriptors and protocol defaults ship as a single-file `hypit.models.v1`
snapshot distributed via `https://cdn.hypit.ai/models/v1/latest.json` (overridable via
`HYPIT_MODELS_CATALOG_URL`, or `off` to stay offline):

1. Cold-start bundled fallback (`models/snapshot.json` + `models/latest.json`) →
2. Verified local disk cache (`<HYPIT_DATA_ROOT>/models/official/`) →
3. Background `If-None-Match` ETag hot-update with atomic swap (incompatible future models are
   isolated as warnings; in-flight Invocations keep their existing bindings while stale pre-update
   quotes are invalidated).

Custom local model descriptors placed under `<HYPIT_DATA_ROOT>/capabilities/` stay physically
isolated from official CDN updates and require an installed Provider binding to run; on duplicate
IDs, the official descriptor wins while preserving the local file and emitting a
`capability-duplicate` diagnostic. Always persist concrete resolved `vendor/model` IDs into
`canvas.json` and Execution invocations so project history stays reproducible.
