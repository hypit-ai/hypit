# Making & Publishing Packs

A Pack shares self-contained production material with other people: a timeline to start from,
components (with their Offerings and covers), assets, and instructions for an Agent. Authors submit
the pure Pack together with external storefront cover/videos to the Hypit community, a server checks
both, an administrator reviews them, and afterwards everybody can download the exact Pack archive
unchanged.

**Submit, publish or take down a Pack only when the user has explicitly asked for it.** Building and
checking stay on this computer and need no permission.

---

## 1. From a Project to a Published Pack

```sh
hypit auth login                                            # Once. The community needs an account
hypit pack profile                                          # Shows the username
hypit pack profile --handle lin                             # Chooses it. Ask the user, it is part of every Pack ID

hypit pack contents <project>                               # Components, Offerings and assets of a project
hypit pack build <project> --id talking-captions            # Writes <project>/../talking-captions-pack and exports its video
hypit pack tags whiteboard                                  # Finds optional storefront tags, in any language
hypit pack validate <directory>
hypit pack submit <directory>
hypit pack status lin.talking-captions                      # Status, problems, reasons of the administrator
```

1. **Build.** `pack build` creates a pure Pack directory with everything taken from the project and
   fills in the Pack ID, the author, the title and a prompt in `pack.json`. When the Pack has a
   timeline, it also exports the finished video through the export of the project, which uses
   prerendered segments again, and takes the cover and the hover preview from it. They are kept
   outside the Pack directory. Studio's Submit Pack dialog does the same.
2. **Fill in.** Write the `summary` in `pack.json`, change `title` and `prompt` when they do not fit,
   put a picture beside each Offering under `components/<path>/offerings/`, and write `SKILL.md`.
3. **Validate.** A Pack without a timeline needs `--cover`. `--cover`, `--preview`, `--video` and
   `--videos` replace what was exported, until the next `pack build`. `--category` and `--tags` are
   optional. Each problem names the file and the field, for example `pack.json summary` or
   `listing cover.poster`. The command ends with exit code 1 while problems exist.
4. **Submit** when the user asks for it. The Host packs the pure Pack directory unchanged
   (`pack.zip === install.zip`), uploads it alongside the external storefront listing media, and
   waits until the server has checked them. In MCP mode pass `wait: false` when a call must be
   short, and read the result with `pack_status`.
5. An administrator reviews the Pack, sets or confirms its storefront `category` / `tags` / `access`,
   and approves or returns it. `pack status` shows `in_review`, `approved` or `returned` with the
   reason.

### Updating a Pack

Change the project and run the same `pack build` again. In an existing directory it replaces only
`timeline.svml`, `canvas.json`, `assets.json`, `components/`, `assets/` and `scripts/`. `pack.json`,
`SKILL.md`, `agents/`, `references/` and any other author-owned files stay as written, and so do the
pictures of Offerings when the project has none. Then validate and submit.

- Without the original directory, `hypit pack checkout lin.talking-captions [directory]` downloads the
  published pure Pack archive and restores its storefront listing cover/videos into the Host's
  external listing staging store.
- Until the update is approved, everybody gets the published release before it. The server tracks
  release versions automatically; Packs themselves carry no internal version field.
- One submission of a Pack can be open at a time. `hypit pack withdraw <packId>` takes it back.
- `hypit pack unpublish <packId>` takes the Pack down and `hypit pack publish <packId>` brings it back
  without another review. Projects made from it keep working.

---

## 2. What a Build Copies

| Command | Content |
| --- | --- |
| `pack build <project> --id <short-id> [directory]` | Timeline, canvas, and the components and assets they use, and `scripts/` |
| `--include logo,assets/extra.wav` | Also these components and assets |
| `--only caption,titles/neon,assets/voice.wav` | Only these components and assets with what they need |

- **Paths stay the same.** `components/titles/neon` and `assets/logo.png` have the same path in the
  project and in the Pack, so the timeline and the canvas need no changes. A component that is one
  file, such as `badge.ts`, becomes the folder `badge/index.ts` and keeps its name `badge`.
- **Components that come with Hypit** (`effects/blur`, `transitions/dissolve`, ...) are copied only
  when the project changed them. Every new project has the others already.
- `canvas.json` keeps its recipes. Generated results and their history stay in the project.
- The build stops and lists the reasons when a component imports an npm package or a file outside its
  own folder, or when something that is used does not exist.

---

## 3. Pure Pack Layout vs. External Storefront Listing

A Pack carries only production files and a single metadata document (`pack.json`). Storefront cover
images, demo videos and shelf metadata live **outside** the Pack so downloaded Packs stay clean and
never need repacking on the server.

```text
talking-captions-pack/
├── pack.json          Title, summary, optional description, author and starter prompt (single metadata file)
├── SKILL.md           Instructions for the Agent of the person who uses it (optional)
├── timeline.svml      Starting point of a project (optional)
├── canvas.json        Generation recipes (optional)
├── assets.json        Asset interpretation overrides (optional)
├── assets/            Images, videos, audio, fonts and .cube files (showable media appear automatically on the Pack page)
├── components/        Source code, one folder for each component, with its Offerings and their covers
├── scripts/           Scripts that belong to the workflow (optional)
├── agents/            Further instructions for Agents (optional)
├── references/        Reference files (optional)
└── ...                Any other author-chosen folders/files (UTF-8 text <= 16 MB or valid media/font/LUT)
```

At least one of a timeline, a component and an asset is needed. The Pack directory structure is free:
authors may keep additional folders such as `docs/`, `examples/` or `media/` as long as every file
is portable and safe (no symlinks, no hidden/system files, no project leftovers like
`hypit.project.json`, `comments.json`, `exports/` or `node_modules/`, no secrets or local absolute
paths). A Pack may have up to 2,000 files, 1 GB unpacked, and 500 MB zipped.

Texts for people are written as a string or a locale map `{ "en": "...", "zh-CN": "..." }`. At least
one language is needed. Readers of other languages see English, or the first language there is.

### `pack.json` (`hypit.pack.v1`)

```json
{
  "format": "hypit.pack.v1",
  "id": "lin.talking-captions",
  "title": { "en": "Talking Captions" },
  "summary": { "en": "Explain a product in three sentences" },
  "description": { "en": "A vertical talking-head template with captions that appear sentence by sentence." },
  "author": { "name": "Lin", "handle": "lin" },
  "prompt": { "en": "Introduce my product with this template" }
}
```

- Required: `format`, `id`, `title` (<= 200 chars), `summary` (<= 1,000 chars), `author.name`,
  `prompt` (<= 4,000 chars; what someone puts in their prompt box to use the Pack).
- Optional: `description` (<= 4,000 chars), `author.handle`, `author.url` (`https://...`).

### Pictures of Offerings & Automatic Asset Showcase

- **Offerings**: The details page shows every component through its Offerings automatically. Title
  and description come from `components/<path>/offerings/<id>.json`, and the cover files sit beside
  it:

```text
components/titles/neon/
├── index.ts
└── offerings/
    ├── warm.json     { "title": { "en": "Warm" }, "parameters": { "label": "WARM" } }
    ├── warm.webp     Picture: WebP, PNG or JPG, up to 1 MB
    └── warm.mp4      Optional video: MP4 or WebM, up to 10 seconds and 5 MB, played under the pointer
```

  A component without `offerings/` has one Offering named `default`. Give it
  `offerings/default.json` with a title and `offerings/default.webp`. Render the picture from the
  component, for example with `hypit nle preview-frames` or a short `hypit nle export`. The editor
  and the community details page show the same cover.
- **Assets**: Every showable image, video and audio file in `assets/` (excluding SVG, fonts and
  `.cube` LUTs) is automatically indexed by `pack validate` and shown on the details page—including
  duration and a 48-point waveform for audio files. No manual card manifest is needed.

### External Storefront Listing (Outside the Pack)

The storefront listing travels beside the pure Pack archive. `pack build` makes the cover and the
video of a Pack with a timeline. A video over 500 MB is encoded once more to fit:

| Field | Required | Content |
| --- | --- | --- |
| `cover.poster` | yes | JPG, PNG or WebP, up to 1 MB |
| `cover.preview` | no | MP4 or WebM up to 5 MB, played while the pointer rests on the cover |
| `videos` | with a timeline | 1 to 3 finished videos (MP4 or WebM, up to 500 MB each), each with optional `poster` (up to 1 MB) |
| `category` | no (platform-owned) | Optional suggestion from `creator-styles`, `launch-video`, `faceless`, `fan-edits`, `talking-head-ugc`, `effects-motion`, `audio-sfx`, `components`; administrators set/confirm the final shelf category |
| `tags` | no (platform-owned) | Optional suggestion of up to 5 existing tag IDs (`hypit pack tags [text]`) |

---

## 4. Components in a Pack

The [component contract](components-and-render.md) applies. In a Pack also:

- Each component is a folder that holds all of its code. It imports files of its own folder, `@hypit/sdk`
  and modules of Node.js such as `node:crypto`. Code of npm packages has to be copied into the folder.
- The entry is `index.ts` (`.tsx`, `.js` and `.mjs` work too). The path of the folder is the name of the
  component: `components/titles/neon/index.ts` is `titles/neon`, with up to 6 names.
- The folders of Hypit (`components/audio`, `color`, `effects`, `elements`, `transitions`, `typography`)
  can hold further components, but cannot be a component themselves.
- Fonts, images, sounds and tables of a component are files in `assets/`, bound with
  `p.asset({ label, defaultAsset: "assets/fonts/title.woff2" })`. The path is relative to the
  project, as in `timeline.svml`. The `assets` of an Offering are written the same way.
- Components draw in a Worker, without `document`, `window` and other parts of a web page.

## 5. Timeline, Canvas and Scripts

- `timeline.svml` and `canvas.json` name files as `assets/...` and components by their path, such as
  `use="titles/neon"`. A component has to be in the Pack or come with Hypit.
- Scripts read and write files of the project they run in, with paths relative to it.
- Passwords, tokens and paths such as `/Users/lin/...` are refused in every text file.

## 6. `SKILL.md`

The Agent of the person who downloads the Pack reads this file. Write what a director needs: rhythm,
structure of the shots, which parameters and assets to replace, sound balance, licenses.

- Link files of the Pack by their path in it (`timeline.svml`, `components/caption/README.md`). They
  have the same path in a project made from the Pack.
- People get the Pack with `hypit pack download <packId>`. The directory becomes a project with
  `hypit project setup init --directory <packId>`, or its components and assets are copied into another
  project.
- An administrator reads every line that runs a command or opens an address, so keep to what is needed.

## 7. Restricted Packs

Accounts with permission can suggest that a new Pack be restricted:
`hypit pack submit <directory> --access pro` (Pro and Ultra), `ultra`, or `invite` (redeem code or
invitation). The administrator decides the final access tier on approval and can change it later.
Public visitors still see the external storefront cover, showcase videos, Offering covers, and audio
waveforms/metadata, while raw asset downloads (`assets/*`) and `SKILL.md` stay protected behind
entitlement.
