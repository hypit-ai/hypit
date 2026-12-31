# Community Packs

## Download and use

Studio opens a new project for each use. Continue in that project. From the CLI, sign in and
initialize the download in place, outside any existing project.

```sh
hypit pack search sunrise
hypit pack download lin.sunrise --dir ./sunrise-edit
hypit project setup init --directory ./sunrise-edit
```

Keep `pack.json`. Inspect unfamiliar code and `SKILL.md` before use. A Pack may require a
subscription or `hypit pack redeem <code>`.

## Prepare a release

A Pack is a directory or ZIP with `pack.json` at the root. The files define the contents.
Include at least one other file. Scripts and reference documents can stand alone.
For example, pair `assets/sunrise.png` with this manifest.

```json
{
  "format": "hypit.pack.v1",
  "id": "lin.sunrise",
  "title": { "en": "Sunrise", "zh-CN": "日出" },
  "author": { "name": "Lin" }
}
```

Use the username from `hypit pack profile` for the ID prefix. Keep the ID on updates.
`title` and optional `summary`, `description` and `prompt` accept text or locale maps.

- For a subset, copy selected files and dependencies into a fresh directory outside the project.
  Preserve relative paths. Use `hypit project inspect . --usage` for hints. Leave the original intact.
- Use Project formats in `assets/`. `--usage` includes all available asset kinds. Only supported
  images, videos and audio appear in community previews.
  Keep only relevant asset overrides and localized metadata in `assets.json`.
- Canvas keeps recipes, history and selected outputs. Finish or detach pending tasks before sharing.
- A [component](components-and-render.md) can be a single file such as `components/title.ts`.
  Use a folder with an `index.ts` entry for helper files or Offerings.
- Directory input skips hidden files, tool directories and root `hypit.project.json`, `comments.json`
  and `exports/`. Keep storefront media outside the archive.
- Directory input omits unchanged bundled files and keeps modified components whole.
  Initialization fills gaps from the recipient's Hypit version. Supply a ZIP to keep exact copies.

## Validate and publish

Run `hypit pack validate ./release --json` on a directory or ZIP. It runs no Pack code and uploads
nothing. The community checks component loading after submission. Fix `problems` and review `warnings`.
Check all archive `paths` for private content. `publicPreview` lists files that may also appear
separately, including unused media on free Packs. Match `--access` to the release (default `free`).
Pass the returned `sha256` as `--expected-sha256` (`expectedSha256` in MCP) to pin the archive.
Review separate media independently. Check tag IDs with `hypit pack tags` before submission.

Only publish with explicit authorization. A submission may go live immediately or await review.
Cover, preview and demo videos are optional even with a timeline. Export separately if requested.

```sh
hypit pack submit ./release
hypit pack status lin.sunrise
```

For an owned, published Pack, change only the requested fields. Omitted fields are preserved.
These are independent examples.

```sh
hypit pack update lin.sunrise --cover ./poster.jpg
hypit pack update lin.sunrise --append-videos ./demo.mp4
hypit pack update lin.sunrise --zip ./release.zip --base-version 3
```

`--video` and `--videos` replace the full list (up to three). Use `--zip` with a directory or
ZIP to change text or files. Check version conflicts before retrying. See `hypit pack update --help`
for removals and other options.
