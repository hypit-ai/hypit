# Making and publishing Packs

A Pack is a directory or ZIP with `pack.json` at its root. The files you include determine what
people download. You can keep multiple working copies of the same Pack anywhere on disk.

## Choose the files

- **Prepared folder or ZIP.** Validate it directly. A registered project is optional.
- **Whole project.** Put `pack.json` beside `hypit.project.json` if the user wants to share all
  eligible files. Directory input skips hidden files, tool directories and the root entries
  `hypit.project.json`, `comments.json` and `exports/`. Unused media, bundled components, scripts
  and reference material can still be included.
- **Part of a project.** Run `hypit project inspect <root> --usage --json` for hints about components,
  Offerings and media. Copy the selected files, dependencies and licenses into a fresh folder
  outside the project. Preserve relative paths. Leave the original project intact. A timeline can
  help locate dependencies, but it cannot tell you which examples the user wants to share.

Keep storefront covers, previews and demo videos outside the selected directory. If making a ZIP
manually, zip the contents without a surrounding folder. ZIP validation checks the supplied archive
as it stands. Make sure it contains only files intended for distribution.

## Write the manifest

This example is a complete manifest for a Pack that includes an image at `assets/sunrise.png`.

```json
{
  "format": "hypit.pack.v1",
  "id": "lin.sunrise",
  "title": { "en": "Sunrise", "zh-CN": "日出" },
  "author": { "name": "Lin" }
}
```

Use `hypit pack profile` to check the signed-in account and username. For a new Pack, use
`<username>.<short-id>`. The short ID is 2–48 lowercase letters or digits with single hyphens
between groups. Keep the ID unchanged for updates.

The required fields are `format`, `id`, `title` and `author.name`. Optional fields include
`summary`, `description`, `prompt`, `author.handle` and `author.url`. Use plain text or locale
maps for the title, summary, description and prompt. Limit each language to 200 characters
for the title, 1,000 for the summary and 4,000 each for description and prompt.

Include at least one timeline, component, asset or nonempty `SKILL.md`. Keep the archive within
2,000 files, 1 GiB unpacked and 500 MiB compressed. Avoid symlinks, secrets and local absolute paths.

## Keep the contents usable

- **Components.** Follow the [component contract](components-and-render.md). Give each component
  a folder with an `index.ts`, `index.tsx`, `index.js` or `index.mjs` entry. For a single-file
  component, copy `components/titles/neon.ts` to `components/titles/neon/index.ts` in the release
  folder and check relative imports. Its component ID remains `titles/neon`. Keep helper code
  inside that folder. Include media, fonts and LUTs under `assets/`.
- **Offerings.** A preset at `components/titles/neon/offerings/warm.json` can have a sibling
  `warm.webp` and `warm.mp4`. Posters accept WebP, PNG or JPEG up to 1 MiB. Motion previews accept
  MP4 or WebM up to 10 seconds and 5 MiB. For a component without presets, the default Offering
  is named `default`. Pictures are optional.
- **Assets.** The community indexes supported images, video and audio under `assets/`. To supply
  localized titles, use the optional `metadata` in `assets.json`. When sharing a subset, keep only
  overrides and metadata for files in the release folder.

```json
{
  "format": "hypit.assets.v1",
  "overrides": {},
  "metadata": {
    "assets/sunrise.png": { "title": { "en": "Sunrise", "zh-CN": "日出" } }
  }
}
```

- **Project documents.** Include `timeline.svml` when sharing an edit. Check relative paths in
  timelines, `canvas.json` and scripts. Omit generation results from the distributed Canvas copy.
- **Guidance.** A Pack's optional `SKILL.md` can explain editable parameters, suggested workflow,
  timing, licenses and commands. Link to files by their path inside the Pack.

## Validate locally

Validation loads component code in a worker. Inspect unfamiliar code and instructions before
running them. Check only trusted sources. Choose the command for the source at hand.

```sh
hypit pack validate ./release --json
hypit pack validate ./release.zip --cover ./poster.jpg --json
```

Check `paths`, `contents`, `problems` and the archive `sha256`. Fix reported issues in the
distribution copy. Review the files for private material even if validation passes. Validation
leaves the source untouched, uploads nothing and saves no storefront draft. To submit the exact
archive you checked, pass its `sha256` as `--expected-sha256` (`expectedSha256` in MCP) on
`submit` or an `update` with `--zip`. This works for directories and ZIPs. Check separate listing
media independently and pass the desired listing flags again.

## Submit a new Pack

Submit or update only with explicit authorization. The service checks every submission.
Accounts with automatic approval can go live as soon as checks pass. Other submissions may
wait for administrator review. Use `hypit pack status lin.sunrise` to check the actual outcome.

```sh
hypit pack submit ./release.zip --cover ./poster.jpg --video ./demo.mp4
```

A directory works in place of the ZIP. All listing media are optional, even with a timeline.
No video is rendered during submission. Administrators manage categories. A suitable cover,
Offering poster or video can supply a thumbnail.

| Option | What to supply |
| --- | --- |
| `--cover` | JPEG, PNG or WebP up to 1 MiB |
| `--preview` | MP4 or WebM hover preview up to 5 MiB |
| `--video` or `--videos` | One path or up to three comma-separated paths to MP4 or WebM files up to 500 MiB each |
| `--tags` | Up to five comma-separated IDs from `hypit pack tags` |
| `--access` | For a new Pack, choose `free`, or with permission `pro`, `ultra` or `invite` |

## Update an owned Pack

Only send the changes. Omitted fields are preserved. Each command below is an independent
example. For a change based on a known version, set `--base-version` to that version. When
omitted, the client reads the current version. If another edit has gone live, review the
changes before retrying.

```sh
hypit pack update lin.sunrise --cover ./poster.jpg
hypit pack update lin.sunrise --preview ./hover.mp4
hypit pack update lin.sunrise --zip ./release.zip --base-version 3
hypit pack update lin.sunrise --videos ./one.mp4,./two.mp4
hypit pack update lin.sunrise --append-videos ./extra.mp4
hypit pack update lin.sunrise --remove video:video-1
hypit pack update lin.sunrise --remove cover,preview,videos
hypit pack update lin.sunrise --clear-tags
```

- To change text or download contents, edit the distribution copy and supply the complete
  replacement directory or ZIP with `--zip`. Keep the same Pack ID. A cover-only update needs
  no archive.
- Both `--video` and `--videos` replace the entire demo list. To delete one video, use its actual
  ID from the published Pack's `community.videos`. At most three videos may remain.
- Use `hypit pack withdraw <id>` for an open submission. Use `hypit pack unpublish <id>` and
  `hypit pack publish <id>` to take down or restore an existing release.

## Download and use

Studio opens the new project when you use a Pack. Work directly in that project. For a fresh
copy from the CLI, run these commands from the parent directory you want to use.

```sh
hypit pack download lin.sunrise --dir ./sunrise-edit
hypit project setup init --directory ./sunrise-edit
```

Keep `pack.json` in place. Each copy has its own `hypit.project.json`, editable files and local
project identity. Read the project's `SKILL.md` if present and inspect unfamiliar code before use.
