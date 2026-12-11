# `@hypit/media`

Execution-independent audiovisual media observations, explicit stream selection, durable picture/audio interpretation,
single-source analytical CST (`color-transform.ts`), and the generalized `ProjectAssetService` (`./asset/service`).
It owns neither NLE placement, delivery, Providers, nor platform execution.

`MediaInterpretation` records display extent, SAR, rotation, source video `averageFrameRate`, bit depth
(`8|10|12|16`), colorimetry (BT.709 / BT.2020 / Display-P3 / HLG / PQ / camera Log), alpha mode
(`opaque` / `straight` / `premultiplied`), exact rational temporal domain, and all usable container audio streams
(`audio` + `audioStreams[]`). `ProjectAssetService` indexes all user-owned files under `<project>/assets/`
(AV media, `.cube` LUTs, fonts, Lottie, 3D models, data), supports non-temporal `asset.reinterpret` overrides,
and resolves normalized `ResolvedVideoRendition` views (`container-stream` | `host-frame-stream`) for preview,
caching, and delivery.

Read an already accepted Media Asset through `ProjectHost.assets`, then pass its interpretation to
`selectMediaSourceWindow(interpretation, { member: "audio", start, duration })` to select an exact source window.
`start` defaults to Media time zero, and an omitted `duration` selects through the end of the Media domain.
The result supplies `start`, `end` and `duration` in the Media clock. NLE placement supplies the program clock.
