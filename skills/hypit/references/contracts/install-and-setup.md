# Install, Bootstrap & Machine Setup

Read this when `hypit` is missing from `PATH`, `hypit doctor` fails, a CLI version mismatch appears
after a Skill update, a download hits a restricted network, or you are setting up a fresh local or
headless Linux environment.

---

## 1. Four Independent Lifecycles

Keep these four layers separate — updating any global tool never rewrites existing video projects:

| Layer | What it provides | How it updates |
| --- | --- | --- |
| **Hypit Skill** | Agent workflow, contracts, and production judgment | `npx skills update hypit -g` (or `npx skills add hypit-ai/hypit -g`; never touches unrelated skills) |
| **Hypit CLI (`@hypit/hypit`)** | `hypit` CLI, embedded `ApplicationHost`, Studio SPA, 5 bundled official component packages, and model snapshot | `npm install -g @hypit/hypit@latest` (or `git pull && pnpm install && pnpm build` inside a source checkout) |
| **Hypit Desktop (if installed)** | Native desktop shell over the same single-user `ApplicationHost` | Desktop's own in-app updater or official installer — **npm never updates Hypit Desktop** |
| **Video Project** | Flat local folder (`hypit.project.json`, `timeline.svml`, `canvas.json`, `assets/`, `components/`) | Frozen per project by design (`components/library/` stays self-contained; global catalog cache refreshes via `hypit library list --refresh`) |

An installed Skill does not install `@hypit/hypit` or Hypit Desktop. Updating Skill, CLI, or
Desktop never rewrites existing project documents, accepted `assets/`, or `components/library/`.

---

## 2. Three-Tier Capability Policy (What to Install vs. Never Pre-Install)

| Tier | Capabilities | Policy |
| --- | --- | --- |
| **Tier 1 · Required once** (verified by `hypit doctor`) | **Node.js `>= 24.0.0`**, **`@hypit/hypit`**, **`ffmpeg` + `ffprobe`**, and **any Chromium-family browser** (Chrome, Edge, Brave, or Chromium) | **Inside Hypit Desktop (`HYPIT_DESKTOP_MANAGED_HOST=1`), all Tier 1 dependencies are already bundled and managed by Desktop** (Node, pnpm, `hypit`, FFmpeg/FFprobe, `uv`/`uvx`, and Electron's built-in Chromium render engine) — never install external Chrome/Chromium, Playwright browsers, FFmpeg, or global `@hypit/hypit`. Outside Desktop, check first and install only what is missing. |
| **Tier 2 · Cloud on-demand** (zero local install) | HypiHub auth (`hypit auth login`) for AIGC, **`transcription.v1`** (cloud WhisperX), and **`video-matting.v1`** | **Do not pre-install local Python/WhisperX.** Pure local-media or code-driven NLE editing needs no login at all; connect HypiHub only when the task calls a hosted capability. |
| **Tier 3 · Optional craft tools** (never pre-install) | **Blender**, **Manim**, **Playwright/Puppeteer**, **VHS**, **`yt-dlp`**, Python/`uv` (CV/3DGS/audio), ComfyUI, or per-project JS libs (`three`, `lottie-web`, `@sparkjsdev/spark`) | **Never install upfront.** Prefer native Hypit capabilities first (NLE `<space>`/`<camera>`, `components/` WebGPU/WGSL). Only when a shot truly calls for an external tool, follow the detection & isolation rules in Section 5. |

---

## 3. Agent Bootstrap Protocol (Detect → Confirm → Install → Verify)

### Step 1: Detect Existing Setup Without Modifying the Machine

```sh
command -v hypit && hypit --version
node -v
hypit doctor --json   # Offline, read-only, never starts the Host
```

- **Reuse before reinstalling**:
  - **Inside Hypit Desktop (`HYPIT_DESKTOP_MANAGED_HOST=1`):** all Tier 1 tools (Node, pnpm, `hypit` CLI, `ffmpeg`, `ffprobe`, `uv`/`uvx`, and the built-in Electron Chromium render backend) are already bundled. Do **not** run `npm install -g @hypit/hypit`, `brew install ffmpeg`, `winget install ...`, `apt install chromium`, or `npx playwright install chromium`. For web browsing or page capture inside Desktop, prefer Desktop's built-in `browser` tool.
  - If `hypit` is already on `PATH` and `hypit doctor --json` returns `"ok": true`, proceed directly.
  - If you are already inside a Hypit contributor repository checkout with `dist/cli.js`, use the
    repository build (`node dist/cli.js ...`) rather than installing a second global copy unless the
    user asks for a global install.
  - Check `npm ls -g @hypit/hypit --depth=0` and `npm prefix -g` if `hypit` was installed globally
    but `<prefix>/bin` is missing from `PATH`.

### Step 2: Install Only Missing Tier 1 Prerequisites

Because installing global packages or system binaries modifies the user's machine, **state clearly
what is missing and confirm before running machine-wide installs**:

1. **Node.js `>= 24.0.0`** (if missing or `< 24`):
   - macOS: `nvm install 24` / `fnm install 24` / `brew install node@24`
   - Windows: `winget install --id OpenJS.NodeJS.LTS -e` (or `fnm` / `nvm-windows`)
   - Linux: `nvm install 24` / `fnm install 24` or NodeSource Node 24
2. **Hypit CLI (`@hypit/hypit`)**:
   ```sh
   npm install -g @hypit/hypit
   ```
   (Or install a user-supplied release tarball: `npm install -g /path/to/hypit-*.tgz`.)
3. **FFmpeg & FFprobe** (if `checks.media.ok` is `false`):
   - macOS: `brew install ffmpeg`
   - Windows: `winget install --id Gyan.FFmpeg -e`
   - Linux (Debian/Ubuntu): `sudo apt update && sudo apt install -y ffmpeg`
   - Custom binary locations: set `HYPIT_FFMPEG_PATH` and `HYPIT_FFPROBE_PATH`.
4. **Chromium-family browser** (if `checks.chromium.ok` is `false` — mostly headless Linux/containers):
   - Auto-detected paths: macOS (Chrome, Chromium, Edge, Brave), Windows (Chrome, Edge, Brave),
     Linux (`/usr/bin/google-chrome`, `google-chrome-stable`, `chromium`, `chromium-browser`,
     `microsoft-edge`, `/snap/bin/chromium`).
   - Headless Linux / container install:
     ```sh
     sudo apt update && sudo apt install -y chromium
     # Or via Playwright's standalone Chromium binary, then point HYPIT_CHROME_PATH to it:
     # npx playwright install chromium
     ```
   - Custom path override: `export HYPIT_CHROME_PATH="/path/to/chrome"`.

### Step 3: Verify Readiness

```sh
hypit doctor --json        # Must report "ok": true (exit 0)
hypit host hardware --json # Optional: starts Host once to verify video encoder & GPU renderer
```

Connect HypiHub **only when the task needs hosted AIGC, transcription, or matting** (see
[AIGC & Canvas](aigc-and-canvas.md) for interactive / `--manual` OAuth flow and bringing your own
third-party API).

---

## 4. Network, Mirrors & Restricted Environments

- **Diagnose from real transfer evidence, never from user language:** do not assume a user needs a
  mirror merely because they speak Chinese. Switch sources only when a download actually stalls or
  fails, preserve already-downloaded caches, and prefer per-command flags / one-shot env vars over
  permanently rewriting `~/.npmrc` or global system configs.
- **Distinguish cache, proxy, and per-client mirrors (they do not substitute for one another):**

| Download client | Relevant mirror control | Caveat |
| --- | --- | --- |
| **npm (`@hypit/hypit`, project JS libs)** | `--registry <url>` or `npm_config_registry` | Mirrors can lag newly published versions — if a version is missing, check registry sync instead of reinstalling blindly. |
| **Python packages (`uv` / `pip`)** | `UV_DEFAULT_INDEX` / `PIP_INDEX_URL` | PyPI mirrors do **not** mirror Python runtimes (`UV_PYTHON_INSTALL_MIRROR`) or model weights (`HF_ENDPOINT`). |
| **System tools & browsers** | `HOMEBREW_BOTTLE_DOMAIN` / OS apt/winget mirror / `PLAYWRIGHT_DOWNLOAD_HOST` | An npm registry mirror never accelerates Chromium, FFmpeg, or Blender binaries. |

---

## 5. Optional Tool Detection & Isolation Hygiene

When a production genuinely needs a Tier 3 external tool (see [External Toolchain](../toolchain.md)):

1. **Check desktop install paths, not just `PATH`:** GUI apps like Blender are often already
   installed at `/Applications/Blender.app/Contents/MacOS/Blender` (macOS) or
   `C:\Program Files\Blender Foundation\Blender *\blender.exe` (Windows) even when `command -v blender`
   returns nothing. Reuse existing installs (`blender -b --python ...`) before proposing a download.
2. **Reuse the system Chromium for Playwright/Puppeteer:** pass `checks.chromium.path` from
   `hypit doctor --json` as `executablePath` (or `channel: "chrome"`) instead of downloading a second
   300MB browser.
3. **Isolate Python tools (`uv run --with ...`):** run Manim, `librosa`, CV, or 3DGS scripts inside
   `uv run --with <pkg>` or a scratch venv — never pollute the user's global system Python.
4. **Scope JS render libraries to the project:** install `three`, `@sparkjsdev/spark`, `lottie-web`,
   `roughjs`, etc. only into that project's optional `package.json`, never globally.
5. **Confirm heavy installs upfront:** before installing multi-hundred-MB tools (Blender, LaTeX/Manim,
   local ComfyUI weights), state the footprint and offer any lighter native Hypit alternative first.

---

## 6. Checking Updates, Desktop Coexistence & Headless/SSH Hosts

Check for updates when the user asks, when `hypit doctor` flags `host.versionMismatch`, or when a
documented command/flag fails with `cli/invalid-usage` (never silently auto-upgrade mid-production
without confirming with the user):

```sh
hypit doctor --check-updates --json   # Checks CLI vs npm latest, running Host release/protocol, and Desktop presence
npx skills list -g                    # Inspect installed Skill channel
hypit library list --refresh          # Refresh the machine-global official Library catalog cache
```

- **Protocol-compatible & Newest-Engine-Wins (`ApplicationHost`):** CLI and Hypit Desktop share one
  detached `ApplicationHost` per user, governed by `protocolVersion`:
  - **Running Host is newer (`versionRelation: "host-newer"`, e.g. Desktop updated ahead of CLI):**
    the CLI never downgrades or kills a newer Host — it reuses the running Host while
    `protocolCompatible` is `true`. **Do not run `hypit host stop --force`** to kill a newer Desktop
    Host; instead upgrade the CLI (`npm install -g @hypit/hypit@latest`).
  - **CLI is newer (`versionRelation: "cli-newer"`):** the next CLI command gracefully hands over an
    older idle Host (or reuses an older busy Host while `protocolCompatible` is `true` so unsaved
    Studio edits stay safe). If `doctor.desktop.installed` is `true`, remind the user to update
    Hypit Desktop via its in-app updater or official installer too.
  - **Skill vs. CLI skew:** updating the Skill (`npx skills update hypit -g`) does not update CLI or
    Desktop; after updating the Skill, re-read the updated files from disk.
- **Headless / SSH / container hosts:**
  - Use `hypit auth login --manual --no-open` (see [AIGC & Canvas](aigc-and-canvas.md)).
  - Use `hypit open --no-open` to print the Studio URL for SSH port forwarding.
  - Point `HYPIT_DATA_ROOT` and `HYPIT_CACHE_ROOT` to persistent writable storage if `$HOME` is ephemeral.
