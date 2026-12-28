# AIGC Execution & Canvas Recipes

AIGC image/video/speech/music/SFX generation and hosted media tools (video matting, video enhance, audio separation, video depth, audio transcription) run through
`@hypit/execution` (embedded in `ApplicationHost` by default). Execution is a transient computation
and handoff runtime — not a long-term media warehouse. Completed jobs close into an ephemeral
**Delivery Spool** that is freed immediately once consumed:
- Project assets (generated video/image/audio, `video-matting.v1`, or saved data) stream straight
  into `assets/` via `hypit asset adopt <invocation> --wait` (zero scratch files, auto-releases
  the Delivery Spool).
- Non-asset or out-of-project outputs (such as `transcription.v1` JSON read directly by a script)
  extract anywhere via `hypit execution collect <invocation> --wait --to <file|dir>` (also
  auto-releasing the Delivery Spool).
- Canvas automatically materializes completed recipe outputs in the Host background as bare files under
  `assets/canvas/` and releases Execution immediately.

---

## 1. Auth, Defaults & Live Capability Catalog

Always inspect live availability before picking a model or composing a request:

```sh
hypit auth status [--json]                                             # Read-only auth state + Hypit account profile & credit balance
hypit auth start-login [--no-open] [--json]                            # Non-blocking OAuth sign-in URL (use `hypit auth login` for interactive CLI wait)
hypit execution catalog --view defaults [--protocol <id>] [--json]     # Saved user preferences, official defaults & effective resolution
hypit execution catalog --view doctor [vendor/model] [--json]          # Credential & catalog health diagnostics
hypit execution catalog [--protocol <id>] [--json]                     # Compact table (or full JSON) of live models & modes
hypit execution catalog <vendor/model> [--json]                        # Single model's live support, restrictions, fields & constraints
```

Users manage persistent per-protocol Agent preferences via Studio (`Settings → Models`) or CLI
(shared across projects in `<HYPIT_DATA_ROOT>/application/settings.json`):

```sh
hypit execution set-default image-generation.v1 --model openai/gpt-image-2
hypit execution set-default image-generation.v1 --model null
```

If `auth status` is `signed-out` or `reconnect`, inform the user and initiate sign-in with
`hypit auth login` (or direct them to `/settings` in Studio):
- **Agent interactive login flow:** `hypit auth login [--no-open]` prints
  `Open this URL to authorize Hypit:\n<url>` to **stderr**, launches the browser unless `--no-open`
  is passed, and waits for either the local callback **or** a pasted `<code>#<state>` proof on
  **stdin**. Run it as a background/interactive command so you can send the URL to the user and keep
  stdin open if needed. On headless/SSH machines where localhost callbacks cannot reach the host,
  pass `--manual --no-open`, send the printed URL to the user, and pipe their returned
  `<code>#<state>` to the waiting process's stdin (closing stdin empty fails immediately).
- Only change saved global defaults (`hypit execution set-default`) when the user explicitly asks to change
  their standing preference.

### Cloud Execution vs. Local Tools

Hypit Execution and Canvas exclusively run Hypit's official hosted cloud capabilities via HypiHub (one sign-in covering all 10 protocols, live credit quotes, balance tracking, and native Canvas integration). Local inference or external media tools (e.g. ComfyUI, local speech/alignment scripts, FFmpeg) live in the local OS tool layer outside Execution — run them via ordinary scripts and bring finished files into the project explicitly with `hypit asset import`. Never echo or hardcode raw credentials in logs, prompts, or project files.

### Ten Standard Protocols (`@hypit/execution/protocol`)

- **Generative (offered in both Execution and Canvas)**:
  - `image-generation.v1` — `mode`: `text` | `edit`; outputs `image`
  - `video-generation.v1` — `mode`: `text` | `frames` | `references` | `edit` | `extend`; outputs `video`
  - `speech-generation.v1` — unified speech & voice: `mode`: `voice` (TTS) | `design` (voice design from description or reference image) | `clone` (voice cloning from audio references), optional `outputFormat`; outputs `audio`
  - `music-generation.v1` — `mode`: `text` | `cover`, optional `outputFormat`; outputs `audio`
  - `sound-effect.v1` — sound effects from `prompt` (+ `duration`, `loop`, `outputFormat`); outputs `audio`
- **Processing & Analysis (Execution only — stay outside Canvas)**:
  - `video-matting.v1` — foreground/alpha matte extraction (`source` video, optional `outputFormat`, `backgroundColor`); outputs `video`
  - `video-enhance.v1` — video upscaling/enhancement and frame interpolation (`source` video, generic `scale`/`resolution`/`fps`/`fpsMultiplier`/`quality`/`outputFormat`, optional card-scoped `scene`/`style`/`bitrateLevel`/`alignSourceSpec`); outputs `video`
  - `audio-separate.v1` — stem separation (`source` audio, optional lowercase `scene`, `outputFormat`); outputs named `audio` stems (`voice`/`background` or `voice`/`music`/`effects`)
  - `video-depth.v1` — per-frame video depth estimation (`source` video, optional `quality`); outputs `video` with `depth` pixel-encoding metadata
  - `transcription.v1` — word-timed JSON transcript (`source` audio, optional `language`, `diarization`); outputs `transcript` JSON

Exact allowed `mode` values, `choices`, `resolution`, `duration`, `aspectRatio`, and reference
limits come from `hypit execution catalog <vendor/model>` (including active live
`restrictions`). Never guess a field name or assume a model supports every protocol mode.

---

## 2. Model Selection & Money Policy

### Four-Step Model Resolution

1. **Honor explicit per-task choice first.** If the user named a specific model for this task or
   shot, use it for this task only — do **not** modify saved global `defaultModels` unless asked.
2. **Resolve local defaults.** Otherwise run `hypit execution catalog --view defaults --protocol <p> --json` and
   read `effectiveDefaults[p]`:
   - `source: "preference"` — user's saved choice; use directly without stopping to ask which model
     to pick.
   - `source: "official"` — official protocol default from `cdn.hypit.ai/models/v1`. If
     `invalidPreference: true` is also set (the previously saved model is retired or no longer in
     the catalog), explicitly tell the user that `saved` is unavailable and that you are proceeding
     with the official default `model` (mentioning they can update or clear it via
     `hypit execution set-default` or Studio `Settings → Models`).
   - `source: "none"` — no active default; inspect `hypit execution catalog --protocol <p>`.
3. **Verify mode, parameters & live support.** Run `hypit execution catalog <model>` to
   confirm the resolved model is `active`, supports the required `mode` and fields (for example,
   video `edit`/`extend`, transparent PNG `background`, voice `clone`/`design`, or reference count
   limits), and is not blocked by live `restrictions` or `unavailable` support. If the default
   cannot satisfy the needed mode/capability, inspect `hypit execution catalog --protocol <p>`,
   pick an active candidate that does, and clearly state why you deviated from the default.
4. **Quote before every paid submission.** Check `hypit auth status` (connection + account balance)
   and run `hypit execution quote` (direct path) or `hypit canvas quote` (Canvas path).

### Explicit Quote States (Never Conflate)

| Quote state | Meaning | Permitted action |
| --- | --- | --- |
| `estimate` / `rates` | Executable account quote for the signed-in Hypit account (includes `binding`; Canvas also issues `quoteId`) | Authorized to submit if within Money policy; pass `--if-binding <binding>` or `--if-quote <quoteId>` |
| `unavailable` (`action: "sign-in"`, optional `reference`) | Signed out / reconnect required. Optional `reference` is a **public reference price** (`origin`, `freshness: "live"\|"cached"`, `updatedAt`), **never** an account price | **Never submit.** Clearly label any shown `reference` as a public reference price with source/freshness and guide `hypit auth login` |
| `unavailable` (other `reason`) | Offline, unsupported operation/spec, or account/offering restriction | **Never submit.** Report exact `reason` and propose a supported mode, resolution, or alternate model |

### Inform Without Blocking vs. Pause & Ask

- **Inform clearly and proceed immediately** when all of the following hold:
  - auth is `signed-in` (and visible account `credits` cover the quote);
  - the user's commission clearly calls for the generation, transcription, or matting;
  - the chosen model follows the resolution order above (explicit choice, saved preference, official
    default, or a comparable substitute required by `mode`); and
  - the quantity/duration is normal for the requested piece.
  Tell the user in one concise line: **model, mode, quantity/duration, and quoted cost** — then
  submit without waiting for confirmation.
- **Pause and ask the user** before submitting whenever:
  1. auth is missing or needs reconnect, or `quote` returns `unavailable`;
  2. `auth status` shows account balance is insufficient or too tight for the planned batch;
  3. the default cannot fulfill the mode and you must switch to a **significantly pricier** model,
     or the work needs an unusually large batch / long total duration / repeated re-rolling; or
  4. the user stated an explicit budget cap or pre-spend approval rule.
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
  "opening": { "path": "./assets/opening.png", "mediaType": "image/png" }
}
```

For `audio` or `video` inputs where duration or source resolution affects billing (such as
`transcription.v1`, `audio-separate.v1`, `video-matting.v1`, or `video-enhance.v1`), include
`"durationSeconds": 12.4` (and `"width": 1920, "height": 1080`, optional `"frameRate": 30` for
resolution-tiered or fps-multiplied video tools) in the resource entry so `quote` computes an exact
estimate.

### Atomic Lifecycle: Quote → Submit → Adopt or Collect

```sh
# 1. Quote and capture executable binding (non-zero exit when unavailable)
hypit execution quote bytedance/seedance-2.5-flash \
  --input request.json --resources resources.json --json

# 2. Submit with anti-drift binding lock (returns { invocation })
#    Submit is instantaneous and non-blocking — fan out parallel calls freely
#    (default local concurrency is 8, configurable in Studio Settings → Models
#    or via HYPIT_EXECUTION_CONCURRENCY; HTTP 429 rate limits back off and retry automatically).
hypit execution submit bytedance/seedance-2.5-flash \
  --input request.json --resources resources.json \
  --if-binding "<binding-from-quote>" [--invocation-id <uuid>] --json

# 3a. Project asset path (video, image, audio, video-matting.v1, or kept data):
#     Streams straight from Execution into assets/ as bare files (probing metadata into cache,
#     supporting multi-output n>1) and immediately releases the Execution Delivery Spool.
hypit asset adopt <invocation-id> --wait \
  --to assets/shots/harbor.mp4 --json

# 3b. Non-asset or out-of-project path (e.g. transcription.v1 JSON or standalone CLI work):
#     Extracts single file (--to <file>) or multi-output directory (--to <dir>) and
#     immediately releases the Execution Delivery Spool.
hypit execution collect <invocation-id> --wait --to ./transcript.json --json
```

- **Consume-and-release semantics (`--keep`):** Both `hypit asset adopt` and `hypit execution collect`
  support `--wait`, optional `--output <name>` / `--resource <name>` filtering, and automatically
  release the Delivery Spool once all selected outputs succeed (leaving the spool intact on any error
  for safe retry). Pass `--keep` only when a second consumer still needs to read the same Invocation.
  You can also inspect status/metadata independently via `hypit execution observe <id> --mode inspect`,
  `hypit execution observe <id> --mode wait`, and `hypit execution observe <id> --mode publication`.
- **Non-mandatory `assets/` adoption:** Only outputs that belong to the project (such as generated
  AV, `video-matting.v1` mattes, or component `data` inputs) need `hypit asset adopt`. Transient
  analysis outputs like `transcription.v1` JSON can be collected anywhere with
  `hypit execution collect <id> --wait --to <path>` without polluting `assets/`.
- **Durable recovery vs. ephemeral Spool:** Lightweight (~1 KB) control-plane checkpoints and
  7-day idempotency tombstones live under `<HYPIT_DATA_ROOT>/execution/hypihub/`; binary output
  bytes live only transiently in `<HYPIT_CACHE_ROOT>/execution-spool/` until released (with
  automatic orphan cleanup after 1h grace / 24h max age / 2 GiB cap). Closing a terminal or detaching
  from `wait` does **not** cancel remote work — resume with `hypit execution observe <id> --mode inspect|wait`,
  `hypit execution collect`, `hypit asset adopt`, or cancel explicitly with `hypit execution cancel <id>` (or `hypit jobs cancel`).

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
hypit canvas inspect --view catalog --json            # Available Canvas models, restrictions & project media
hypit canvas edit --schema                            # Exact closed JSON Schema of additive/modifying CanvasStudioOperations
hypit canvas remove --schema                          # Exact closed JSON Schema of destructive Canvas removal/disconnect/clear ops
hypit canvas inspect <node-id> --view node --json     # Evaluated fields, live support & node issues
hypit canvas inspect <node-id> --view history --json  # Pending Invocations & materialized project outputs
hypit canvas history undo|redo [--steps <n>] --json   # Undo/redo recent CLI canvas edits
hypit studio open --mode canvas                       # Open canonical Canvas in Hypit Studio
```

### Edit via Semantic Operations (`canvas edit`, `canvas history`)

`canvas edit --input <ops.json|-> [--if-revision <rev>]` executes one or more semantic
`CanvasStudioOperation` entries atomically through the Canvas Product Session (accepts a single
operation object, an array of operations, or `{ ifRevision?, operations: [...] }`; backend
allocates node IDs on `node.create` / `node.create-batch` / `node.duplicate` and returns them in
`ids` and `steps`):

```json
{
  "ifRevision": "<revision-from-canvas-inspect>",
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

Supported semantic `CanvasStudioOperation` kinds (18 total — query `hypit canvas edit --schema` for non-destructive ops and `hypit canvas remove --schema` for destructive removals/disconnections/clears):
- **Nodes**: `node.create`, `node.create-batch`, `node.duplicate`, `node.rename`, `node.set-model`, `node.set-media` (`canvas edit`); `node.remove` (`canvas remove`).
- **Layout**: `node.move-batch`, `node.resize` (`canvas edit`).
- **Wiring**: `wire.connect` (`canvas edit`); `wire.disconnect` (`canvas remove`).
- **Inputs**: `input.set-value` (literal JSON value, or omit `value` to clear), `input.set-resource` (`set` / `append` / `replace-all` / `reorder` via `canvas edit`; `remove` / `clear` via `canvas remove`, with `{ media: { path } }` or `{ from: { node, output } }`, auto-clamping model `maxSum` partner fields).
- **Results**: `result.select`, `result.follow`, `result.detach` (`canvas edit`); `result.remove` (removes record from `canvas.json` only, never deletes disk files), `result.clear` (`canvas remove`).

Use `hypit canvas history undo [--steps <n>]` / `hypit canvas history redo [--steps <n>]` to step through Canvas edits.
CLI calls share the `cli` history by default. To isolate conversations, set the `HYPIT_HISTORY_KEY`
environment variable to a unique value per conversation. Reuse it for every edit, undo and redo.
History lasts only as long as the Host retains it.

### Quote → Invoke → Wait (Auto-Materialized into `assets/canvas/`)

```sh
# 1. Quote node (prints price/reference provenance; exits non-zero if no executable quoteId)
hypit canvas quote hero-portrait --json

# 2. Invoke with both revision lock and quote lock
hypit canvas invoke hero-portrait \
  --if-revision "<revision-from-quote>" \
  --if-quote "<quoteId-from-quote>" [--invocation-id <uuid>] --json

# 3. Wait for Execution completion & automatic materialization as bare files under assets/canvas/
hypit canvas wait hero-portrait --json
```

- **Host-backed background settlement & immediate release:** `canvas invoke` attaches a
  Host-managed background settlement task (`ApplicationHost.jobs`), so even if the CLI exits or a
  Studio tab closes, the completed Publication still materializes as bare files directly under
  `assets/canvas/`, updates `results[node].current` to `{ kind: "media", media: { path } }`,
  and immediately releases the Execution Delivery Spool. Steady-state `canvas.json` holds zero
  Execution pointers, and outputs are ready immediately for downstream Canvas nodes and
  `timeline.svml`.
- **Terminal failure convergence:** If an Invocation fails, is cancelled, expires, or cannot be
  materialized, it leaves `pending[]`, records a self-contained `lastFailure` summary on
  `results[node]`, releases the Execution Delivery Spool, and unblocks `canvas wait` immediately.
- Pass `--invocation-id <uuid>` to `canvas wait` / `canvas cancel` when targeting a specific
  pending run.
- **Strong vs. weak reference protection:** `media` nodes, wired recipe inputs, and
  `results[node].current` are strong references protected by `hypit asset remove`. Unselected history
  entries in `results[node].outputs` are weak references and can be deleted directly from disk via
  `hypit asset remove <path>` or the Media Bin `"Canvas"` folder; `result.remove` only removes the
  record from `canvas.json`.

---

## 5. Official Model Catalog Distribution

Official model descriptors and protocol defaults ship as a single-file `hypit.models.v1`
snapshot distributed via `https://cdn.hypit.ai/models/v1/latest.json` (overridable via
`HYPIT_MODELS_CATALOG_URL`, or `off` to stay offline):

1. Cold-start bundled fallback (single-file `models/snapshot.json` with `updatedAt`) →
2. Verified local disk cache (`<HYPIT_CACHE_ROOT>/channels/models/`, automatically refreshed when an upgraded app bundles a newer `updatedAt`) →
3. Background `If-None-Match` ETag hot-update with atomic swap, immediate HypiHub `/v1/models` cache invalidation, and live Canvas/Settings propagation (incompatible future models are isolated as warnings; in-flight Invocations keep their existing handlers while stale pre-update quotes are invalidated).

Always persist concrete resolved `vendor/model` IDs into `canvas.json` and Execution invocations so
project history stays reproducible.
