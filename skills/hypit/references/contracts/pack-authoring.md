# Making & Publishing Packs

A Pack shares production material with other people: a timeline to start from, components, assets and
instructions for an Agent. Authors submit a Pack to the Hypit community, a server checks it, an
administrator reviews it, and afterwards everybody can download it.

**Submit, publish or take down a Pack only when the user has explicitly asked for it.** Building and
checking stay on this computer and need no permission.

---

## 1. From a Project to a Published Pack

```sh
hypit auth login                                            # Once. The community needs an account
hypit pack profile                                          # Shows the username
hypit pack profile --handle lin                             # Chooses it. Ask the user, it is part of every Pack ID

hypit pack contents <project>                               # Components, Offerings and assets of a project
hypit pack build <project> --id talking-captions            # Writes <project>/../talking-captions-pack
hypit pack tags whiteboard                                  # Finds tags for community.json, in any language
hypit pack validate <directory>                             # Lists every problem. Repeat until there is none
hypit pack submit <directory>                               # Checks, uploads, waits for the check on the server
hypit pack status lin.talking-captions                      # Status, problems, reasons of the administrator
```

1. **Build.** `pack build` creates the directory with everything taken from the project and fills in
   the Pack ID, the author, the title and the needed Hypit version.
2. **Fill in.** Edit `pack.json`, `display.json` and `community.json`, put the cover and the videos
   into `media/`, put a picture beside each Offering, and write `SKILL.md`. Section 3 describes them.
3. **Validate.** Each problem names the file and the field, for example
   `display.json cards[0].preview.poster`. The command ends with exit code 1 while problems exist.
4. **Submit** when the user asks for it. The command waits until the server has checked the Pack and
   prints the problems it found. In MCP mode pass `wait: false` when a call must be short, and read
   the result with `pack_status`.
5. An administrator reviews the Pack. `pack status` shows `in_review`, `approved` or `returned` with
   the reason.

### Updating a Pack

Change the project and run the same `pack build` again. In an existing directory it replaces only
`timeline.svml`, `canvas.json`, `assets.json`, `components/`, `assets/`, `scripts/` and
`minEngineVersion`. The three JSON files, `media/`, `SKILL.md`, `agents/` and `references/` keep
what the author wrote, and so do the pictures of Offerings when the project has none. Then validate
and submit.

- Without the original directory, `hypit pack checkout lin.talking-captions [directory]` downloads the
  published version, including its videos, as a directory that can be changed.
- Until the update is approved, everybody gets the version before it. The server counts versions.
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
- **Restricted content.** Some Packs can be downloaded only with a subscription, a redeem code or an
  invitation. When a project uses their components or assets, only accounts with permission can build
  the Pack. Others get the list of what to replace. Every downloaded component folder has an
  `origin.json` that names its Pack, and the one beside `pack.json` names the assets. Keep these files
  when you copy or rename things. The server also compares the content itself with every restricted Pack.

---

## 3. The Directory

```text
talking-captions-pack/
├── pack.json          Title, description, author, needed Hypit version
├── display.json       Summary, cover, videos and cards for assets
├── community.json     Category, prompt and tags
├── media/             Cover, videos and previews that display.json names
├── SKILL.md           Instructions for the Agent of the person who uses it (optional)
├── timeline.svml      Starting point of a project (optional)
├── canvas.json        Generation recipes (optional)
├── assets/            Images, videos, audio, fonts and .cube files
├── components/        Source code, one folder for each component, with its Offerings and their pictures
├── scripts/           Scripts that belong to the workflow (optional)
├── agents/            Further instructions for Agents (optional)
├── references/        Reference files (optional)
└── CREDITS.md         Other .md, .txt, .srt and .json files (optional)
```

At least one of a timeline, a component and an asset is needed. `assets/` and `components/` may also
hold `.txt`, `.md`, `.json` and `LICENSE` files, such as the license of a font. Everything else is
refused. Files in `media/` that `display.json` does not name stay on this computer. A Pack may have
2,000 files and 1 GB, and 500 MB when it is packed. Each of the three JSON files may have 512 KB.

Texts for people are written in one or more languages, `{ "en": "...", "zh-CN": "..." }`. At least one
is needed. Readers of other languages see English, or the first language there is.

### `pack.json`

```json
{
  "format": "hypit.pack.v1",
  "id": "lin.talking-captions",
  "title": { "en": "Talking Captions" },
  "description": { "en": "A vertical talking-head template with captions that appear sentence by sentence." },
  "author": { "name": "Lin", "handle": "lin" },
  "minEngineVersion": "1.0.0"
}
```

All fields are required. `handle` is the username, the first half of the ID. A title has at most 200
characters.

### `display.json`

```json
{
  "format": "hypit.pack-display.v1",
  "packId": "lin.talking-captions",
  "summary": { "en": "Explain a product in three sentences" },
  "cover": { "aspect": "9:16", "poster": "media/cover.webp", "preview": "media/cover.mp4" },
  "videos": [{ "id": "main", "src": "media/demo.mp4", "poster": "media/demo.webp", "aspect": "9:16" }],
  "cards": [
    {
      "id": "voice-sample", "packId": "lin.talking-captions", "kind": "asset",
      "asset": "voice.wav", "assetKind": "audio", "title": { "en": "Sample voice" }
    }
  ]
}
```

| Field | Required | Content |
| --- | --- | --- |
| `summary` | yes | One sentence |
| `cover.poster` | yes | JPG, PNG or WebP, up to 1 MB |
| `cover.preview` | no | MP4 or WebM up to 5 MB, played while the pointer rests on the cover |
| `videos` | with a timeline | 1 to 3 finished videos as MP4 or WebM, each with a `poster` |
| `cards` | yes | Images, videos and audio files to show on the details page. The list may be empty |

A card has `kind: "asset"` and names an image, video or audio file in `assets/`, without the folder. It
is shown itself. SVG files, fonts and `.cube` files cannot be cards. The length and waveform of audio
are read from the file. `pack contents` and `pack build` list the assets to choose from.

### Pictures of Offerings

The details page shows a component through its Offerings. Title and description come from
`components/<path>/offerings/<id>.json`, and the picture is the file with the same name beside it:

```text
components/titles/neon/
├── index.ts
└── offerings/
    ├── warm.json     { "title": { "en": "Warm" }, "parameters": { "label": "WARM" } }
    ├── warm.webp     Picture: WebP, PNG or JPG, up to 1 MB
    └── warm.mp4      Optional video: MP4 or WebM, up to 10 seconds and 5 MB, played under the pointer
```

A component without `offerings/` has one Offering named `default`. Give it `offerings/default.json` with
a title and `offerings/default.webp`. Render the picture from the component, for example with
`hypit nle preview-frames` or a short `hypit nle export`. An Offering without a picture is left out of
the details page, and `pack validate` lists these files. The editor shows the same picture.

### `community.json`

```json
{
  "format": "hypit.community.v1",
  "category": "talking-head-ugc",
  "prompt": { "en": "Introduce my product with this template" },
  "tags": ["mrbeast", "whiteboard"]
}
```

- `category` is one of `creator-styles`, `launch-video`, `faceless`, `fan-edits`, `talking-head-ugc`,
  `effects-motion`, `audio-sfx`, `components`.
- `prompt` is what someone would type to use the Pack. It is put into their prompt box and they send it.
- `tags` are up to 5 IDs of existing tags. Find them with `hypit pack tags [text]`.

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
  `p.asset({ label, defaultAsset: "fonts/title.woff2" })`. The path is relative to `assets/`.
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

Accounts with permission can wish that not everyone may download a new Pack:
`hypit pack submit <directory> --access pro` (Pro and Ultra), `ultra`, or `invite` (redeem code or
invitation). The administrator decides. Such a Pack never shows its original assets, so each asset card
needs a `preview` that is another file: `poster` or `motion` for images and videos, `audio` for sound.
Pass the same `--access` to `pack validate` to check this.
