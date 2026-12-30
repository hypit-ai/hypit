# Workspace, CLI & Local System

Hypit runs one long-lived local `ApplicationHost` per user. Every `hypit` CLI command is a thin
client over that same Host, sharing single-writer Services, recovery journals, `HostCpuGate` / `RenderClientGpuGate`, and
SSE/WS live updates with Hypit Studio.

Use `--json` on any command for structured machine-readable output (and standard shell tools like
`jq` or `grep` for filtering).

---

## 1. Project Boundary & Bootstrap

A Project Boundary is an ordinary local directory containing `hypit.project.json`. Boundaries never
nest; the CLI resolves the nearest ancestor `hypit.project.json` unless `--project <directory>` is
passed explicitly.

```sh
hypit project list
hypit project setup create --name "Product Launch" [--dir ~/Documents/Hypit/Projects]
hypit project setup init [--directory <dir>] [--name "Product Launch"]
hypit project inspect [directory-or-id] --json
hypit project setup rename --name "Product Launch v2" [--project <directory>]
hypit project unregister [directory-or-id]   # Removes from registry and clears project caches, keeps files on disk
hypit project trash [directory-or-id]        # Moves project folder to OS Trash & clears caches (requires localFilesystem)
```

To create a project in an exact custom directory path outside `defaultProjectsDir`, create the
folder with `mkdir -p <dir>` and run `hypit project setup init --directory <dir> --name "<Name>"`.

Each project has **one canonical root document per domain owner**, lazily initialized on first use
(there is no multi-document CLI file argument):
- `timeline.svml` — NLE edit (`hypit nle ...`)
- `canvas.json` — AIGC recipe graph (`hypit canvas ...`)
- `comments.json` — timestamped review feedback (`hypit comments ...`)

Every project is 100% self-contained under `assets/` and `components/` (zero `node_modules/`
required; optional `package.json` + lockfile is only for external third-party npm libraries such as
`three`).

Inside `<project-root>/.hypit/` live rebuildable local caches and scratch outputs (not versioned
author facts):
- `.hypit/cache/components/` — `esbuild` outputs (`entry.mjs`, `client.mjs`, `_jsx-shim.mjs`) for
  local and Pack-adopted components.
- `.hypit/cache/cover.{jpg,png,webp}` (+ `cover.json`) — automatically generated project cover
  produced by active project internals (NLE opening frame → Canvas visual output → Assets poster)
  and served read-only by Studio (`/projects`).
- `.hypit/review/` — conventional scratch folder inside the Project Boundary for temporary
  `hypit nle preview-frames` inspection stills and contact sheets.

### Multi-Project & Cross-Session Discipline

- **Never borrow across unrelated projects:** a similarly named directory under `defaultProjectsDir`
  is not an implicit asset library. Only read assets outside the active Project Boundary when the
  user explicitly supplied that path.
- **Existing drafts are not finished delivery:** finding an older export or similar video on disk
  only tells you what material exists; never pass it off as the newly requested deliverable.
- **Resume from present facts:** when taking over an existing project in a new session, inspect live
  state first (`hypit project inspect`, `hypit nle inspect`, `hypit canvas inspect`,
  `hypit comments list`, `hypit jobs list`) so you preserve unrelated user edits, reuse accepted
  assets, and continue in-flight Invocations rather than rebuilding from scratch.

---

## 2. Host Lifecycle & Studio Handoff

CLI commands and non-read-only MCP tools auto-start the local Engine when needed. In MCP mode,
read-only tools (`readOnlyHint: true`) never auto-start the Host or register projects — if
`host_status` reports `stopped` or a read returns `host-not-running`, run `hypit host start`
yourself, and register existing projects via `studio_open` (`noOpen: true`) or `project_setup`
before retrying reads:

```sh
hypit host status [--no-include-hardware] [--json]   # Local doctor checks, running Host status, roots & GPU/encoder hardware
hypit host check-updates [--json]                  # Check npm registry for newer @hypit/hypit releases
hypit host start [--port <port>] [--endpoint-file <path>]
hypit host stop [--force]
hypit jobs list --json                                                  # Active background jobs (export/proxy/pack/invocation)
hypit jobs cancel <job-id> --json                                       # Cancel a running background job
hypit mcp [--profile full|core] [--tiers core,paid,destructive,code]    # Start built-in stdio MCP server (or run `hypit-mcp`)
```

Studio interface preferences (theme, language, default projects directory) live in Studio
(`/settings`); Agent model defaults live on `hypit execution catalog --view defaults` / `hypit execution set-default` / `hypit execution clear-default`.

Open a project directly in Hypit Studio at the right workspace mode:

```sh
hypit studio open [project] [--mode timeline|canvas|comments] [--no-open]
```

### Live Context & Review Comments

When collaborating alongside an open Studio session, inspect what the user is currently viewing before making assumptions:

```sh
hypit studio context [--project <dir>] [--surface <id>] --json
hypit comments list [--status open|resolved|all] [--composition <id>] --json
hypit comments write add --at 12.5 --text "Check framing" [--marks '<json|file|->'] [--composition <id>]
hypit comments write resolve|reopen --comment-id <id> [--text "Fixed"]
hypit comments remove <comment-id>
```

- When `--composition` is omitted on `comments add`, the CLI automatically resolves the project's
  canonical `timeline.svml` root composition ID so comments appear in Studio's Comments panel.
- `--marks` accepts a JSON object or array (inline JSON, file path, or `-` for stdin) of
  `FeedbackMark` entries (`box`, `arrow`, `path`, `text` in normalized `[0, 1]` coordinates with
  optional `color`).

---

## 3. Symmetric Assets & Unified Packs (`1 Pack = 1 .zip`)

`ProjectAssetService` (`assets/`) and `ProjectComponentService` (`components/`) follow one uniform
**copy-into-project** rule: `ApplicationHost.packs` caches Packs locally under
`<HYPIT_DATA_ROOT>/packs/<packId>/` (bundled official Packs such as `hypit.text`, `hypit.elements`,
`hypit.color`, `hypit.motion`, `hypit.audio` live in that exact same directory) and copies selected
components or assets idempotently into `<project>/components/packs/<packId>/<slug>` and
`<project>/assets/packs/<packId>/<relPath>` on adoption. After adoption, the project directory is
the sole runtime truth.

### Packs

Packs come from the Hypit community, where anyone with an account publishes them after a review.
Installing needs `hypit auth login`.

```sh
hypit pack list [text] [--category <c>] [--tag <id>] [--author <username>] [--sort popular|installs|newest]
hypit pack list --state ready                               # Installed Packs only, works offline
hypit pack tags [text]                                      # Tags with their names in every language
hypit pack inspect <packId>
hypit pack install <packId>[@<version>] [--force]
hypit pack redeem <code>                                    # Right to install one Pack, then install it
hypit pack adopt <packId> --component <slug> [--offering <id>] [--existing keep|replace] [--project <dir>] [--install]
hypit pack adopt <packId> --asset <relPath> [--project <dir>] [--install]
hypit pack new-project <packId> [--name "<Name>"] [--dir <parent>] [--root <dir>] [--install]
hypit pack remove <packId>
```

- `pack install` downloads and extracts a single `.zip` into `<HYPIT_DATA_ROOT>/packs/<packId>/`
  with streaming progress in `ApplicationHost.jobs` without modifying any project.
- **Updates.** The Host asks the community for new versions when it starts. `pack list` marks a Pack with
  `update available`, or with `taken down` when an administrator removed it. `pack install <packId> --force`
  installs the current version, and `pack install <packId>@1` a certain one. Projects keep the copies they have.
- **Restricted Packs** (`access` is `pro`, `ultra` or `invite`) need that subscription, or a redeem code from
  the user. `pack install` fails with `entitlement_required` and names what is needed. Never guess codes.
- `pack adopt` copies strictly the requested component (`@<packId>/<slug>`), asset, or `--items` batch
  (auto-closing declared companion assets at `--offering` granularity when provided) into the target
  Project Boundary. It is pure-local by default (failing with `pack-not-installed` if a Pack is missing
  unless `--install` is passed).
- When the project has another version of a component, `pack adopt` changes nothing and fails with
  `pack-component-exists`. `--existing keep` uses the copy in the project. `--existing replace` replaces it
  together with its assets, which changes the clips that use it, so ask the user first.
- `pack adopt` also changes nothing when the timeline would no longer open, and fails with
  `pack-component-incompatible`. It names what the timeline uses and the Pack does not have. Remove those clips
  first, or keep the copy.
- `pack new-project` copies the Pack's `timeline.svml`, `canvas.json`, `assets/`, `components/`, and
  any referenced bundled official Pack components into a brand-new standalone project directory.

To make a Pack from a project, check it and publish it, read
[Making & Publishing Packs](pack-authoring.md).

### Project Assets (`assets/`)

Supports `video`, `image`, `audio`, `lut` (`.cube`), `font`, `lottie`, `model-3d`, and `data`:

```sh
hypit asset inspect [--kind video|image|audio|lut|font|lottie|model-3d|data] --json
hypit asset inspect assets/take-1.mp4 --json   # Dimensions, averageFrameRate, colorimetry, alpha, audioStreams
hypit asset import /path/to/clip.mp4 [--to assets/takes/take-1.mp4] [--folder takes]
hypit asset import /path/to/look.cube --to assets/looks/film.cube
hypit asset adopt <invocation-id> [--wait] [--output <name>] [--resource <name>] [--to assets/shots/hero] [--folder shots] [--keep]
hypit asset remove-folder <folder-path>        # Permanently removes real folder under assets/ (blocked if any file inside is referenced)
hypit asset remove assets/unused.mp4           # Refuses removal if strongly referenced by timeline.svml or canvas.json
```

All project assets are plain bare files stored directly inside `<project>/assets/` (or any real
subfolder under `assets/`); copying or dropping files directly into `assets/` is picked up
automatically and probed into `.hypit/cache/assets/probe.json`. `--to` sets the explicit target
file path under `assets/` (for multi-output `asset adopt`, `--to` acts as a directory prefix under
`assets/`), and `--folder` places the file inside a real subfolder under `assets/`. `asset adopt`
streams completed Execution outputs directly into `assets/` without scratch files and releases the
Execution Delivery Spool by default (pass `--keep` only when another consumer still needs the same
Invocation). `asset remove` and `asset remove-folder` protect all `timeline.svml` references (including
font/LUT parameter paths) plus `canvas.json` strong references (`media` nodes, wired inputs, and
`results[id].current`), while allowing unselected `results[id].outputs` history to be removed.

For HDR / 10-bit / P3 / camera Log / premultiplied alpha / multi-audio-stream footage, fix metadata
non-destructively in optional `<project>/assets.json` without touching timeline timing — or rename/move
files and folders on disk with automatic reference rewriting across `timeline.svml`, `canvas.json`,
and `assets.json` — via `asset update`:

```sh
hypit asset update assets/take-1.mp4 \
  [--preset <name>] [--primaries <p>] [--transfer <t>] [--matrix <m>] [--range <r>] \
  [--alpha straight|premultiplied] [--rotation 0|90|180|270] [--sar <num:den>] [--audio-stream <idx>] [--name "hero"]
```

Reinterpretation automatically invalidates derived proxies, segment caches, and Smart Render
eligibility for that asset.

### Project Components (`components/`)

```sh
hypit component inspect [--kind component|process|transition] [--scope all|local|official] [--list-files] --json
hypit component inspect @hypit.text/text-fine#caption [--compact] --json  # Uses, catalogOfferings, assetSlots, animatablePaths, defaults & schema
hypit component inspect [<slug>] --mode check                        # Compiles & validates local components with esbuild
hypit component read components/badge.ts                             # Read UTF-8 source strictly inside <project>/components/
hypit component write components/badge.ts --file ./badge.ts          # Write & hot-compile via esbuild inside <project>/components/
hypit component remove components/badge.ts                           # Remove file/folder inside <project>/components/
```

Use `--compact` on `component inspect` (and `nle inspect --item`) first to keep output small, then
re-run without `--compact` only when you need the full default parameters or Inspector schema.

---

## 4. Local System Layout, Environment Variables & Diagnostics

### OS Roots & Persisted State

| Root / Env override | Default OS path | Contents |
| --- | --- | --- |
| `HYPIT_DATA_ROOT` | macOS: `~/Library/Application Support/Hypit`<br>Win: `%LOCALAPPDATA%\Hypit`<br>Linux: `~/.local/share/hypit` | `application/{settings,projects}.json` (shared settings, `defaultModels`, project registry)<br>`credentials/` (OS-backed OAuth credential metadata, `0o600`)<br>`packs/` (read-only local Pack cache, including bundled official Packs)<br>`execution/hypihub/` (KB-level Invocation checkpoints, idempotency tombstones & public rate cache; ephemeral runtime endpoint files, UDS sockets & single-instance locks live in the OS runtime temp dir, never in `HYPIT_DATA_ROOT`) |
| `HYPIT_CACHE_ROOT` | macOS: `~/Library/Caches/Hypit`<br>Win: `%LOCALAPPDATA%\Hypit\cache`<br>Linux: `~/.cache/hypit` | Rebuildable `media-proxies/`, `render-segments/`, `render-remux/`, thumbnails, programme preview caches, the `channels/models/` CDN snapshot cache & ephemeral `execution-spool/` delivery buffers (safe to wipe when idle) |
| `HYPIT_PROJECTS_DIR` | `~/Documents/Hypit/Projects` | Default parent directory for `hypit project setup create` |

### All Local Environment Overrides

- **Paths**: `HYPIT_DATA_ROOT`, `HYPIT_CACHE_ROOT`, `HYPIT_PROJECTS_DIR`
- **Local render toolchain**: `HYPIT_CHROME_PATH`, `HYPIT_FFMPEG_PATH`, `HYPIT_FFPROBE_PATH`
  (Chromium auto-discovers Chrome/Chromium/Edge/Brave when unset)
- **Official CDN endpoints**:
  - `HYPIT_MODELS_CATALOG_URL` (default `https://cdn.hypit.ai/models/v1/latest.json`; set `off` for offline-only)
  - `HYPIT_CDN_ORIGIN` (default `https://cdn.hypit.ai`; the origin Packs are downloaded from)
  - `HYPIT_DISCOVER_URL` (default `https://cdn.hypit.ai/community/`; the community page in Studio)
- **HypiHub**: `HYPIHUB_BASE_URL` (default `https://hypit.ai`) and `HYPIHUB_CLIENT_ID` select another HypiHub, such as
  a test environment. Each has a sign-in of its own. They are read when the Host starts.
- **Host lifecycle**: `HYPIT_IDLE_TIMEOUT_MS` (idle exit grace period in ms; default `600000`, `0` disables auto-exit)

### Transport, Hardware Gate & Error Contract

- **Transport & isolation**: CLI communicates over per-user UDS / Named Pipe (same-user trusted) and
  browser Studio uses loopback HTTP + Bearer token. Pass `--endpoint-file <path>` (plus custom
  `HYPIT_DATA_ROOT`) to isolate a separate Host instance for automation or testing.
- **`HostCpuGate` & `RenderClientGpuGate` priority**: host CPU/FFmpeg work (1-slot serial proxy generation preempted by priority media/audio jobs) is isolated from client GPU/encoder scheduling (`EXPORTING > FOREGROUND_BUSY > IDLE_BACKGROUND`, coupled only on co-located loopback hosts) so multi-file imports never saturate CPU or GPU.
- **Uniform error envelope & CLI exit codes**: `--json` failures return
  `{ category, code, owner, message, subject?, retryAfterMs? }` with deterministic exit codes:
  `2` (`invalid-request`), `3` (`not-found`), `4` (`conflict` / `precondition`), `5` (`unauthorized`),
  `6` (`unavailable`), `7` (`rejected`), `70` (`internal`), and `130` (`SIGINT`).

---

## 5. Boundary With External Tools

`hypit` intentionally owns only Hypit authorities (ProjectHost, Execution, Canvas, NLE, Studio,
Rendering). Keep external utilities (downloading reference footage, browser screen recording, raw
audio/beat/face-tracking scripts, JSON filtering with `jq`, parallel/retry orchestration in shell or
Node) outside the CLI contract; bring only their clean outputs into Hypit via `hypit asset import`
or explicit NLE/Canvas edits.
