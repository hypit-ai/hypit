# `@hypit/media`

Internal workspace package owning execution-independent audiovisual `MediaInterpretation` (10-bit/HDR/P3/Log/premultiplied/multi-audio streams, analytical CST, framed binary preview wire codec), the single-source MIME ↔ extension registry (`normalizeMediaType`, `isAudiovisualMediaType`, `mediaFileExtension`, `inferAudiovisualMediaType`), and the bare-file `ProjectAssetService` (recursive `<project>/assets/` directory tree, `.hypit/cache/assets/probe.json` probe cache, optional sparse `<project>/assets.json` overrides, neutral `adoptStream(...)` streaming adoption, `asset.reinterpret`, atomic path-rewriting moves/renames, content-addressed derived filmstrip/waveform previews `assets.views.sourcePreview`, and playable renditions).

- **Exports**: `.` (interpretation, CST math & MIME registry), `./asset`, `./asset/service`, `./asset/service/node`.
