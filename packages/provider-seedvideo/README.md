# `@hypit/provider-seedvideo`

Optional Hypit `0.3.1` Runtime Provider for **[SeedVideoAPI](https://seedvideo.space/?utm_source=hypit)** — discounted pay-as-you-go AI video generation with **real-human portrait reference support**, flat per-job rates, zero monthly subscription, and **100% automatic failure refunds**.

| Hypit Capability | SeedVideoAPI Model | Price (USD) | Duration | Ref Limits (Img / Vid / Aud) | Real-Human Refs |
| --- | --- | --- | --- | --- | --- |
| `@hypit/minimax-h3@1#minimax-h3` | `hailuo-h3` | **`$0.31 / job` flat** (-66% vs. official) | 4–15s | 9 / 3 / 3 | Supported |
| `@hypit/seedance@1#seedance-2.5` | `seedance-2.5-pro-flat` | **`$1.69 / job` flat** | 5–30s | 30 / 10 / 10 | Supported |

Additional models available on the same API key (`GET https://seedvideo.space/v1/models`):
- `seedance-2.6-pro`, `seedance-2.6-flash`, `magi-2-1080p` (`$1.39` flat 4–30s 1080p), `kling-4.5-pro` (`$0.071/s` 1080p), `pixverse-v7-flat` (`$2.15` flat 3–60s), `happywan-pro`, `muse-2.0-720p` (`$0.013/s`), and `image-2.6-sunburst-4k` (`$0.013/image`).

## Protocol & Limits

Both capabilities use the unified asynchronous SeedVideoAPI REST contract:
- Submit: `POST https://seedvideo.space/v1/videos/generations`
- Poll: `GET https://seedvideo.space/v1/videos/tasks/{task_id}`
- Auth: `Authorization: Bearer sk-vid-...` (get `$0.10` free trial credit at [seedvideo.space/dashboard](https://seedvideo.space/dashboard?utm_source=hypit))
- Normalization: `minimax-h3` resolutions (`768P`/`2K`) map to `hailuo-h3` `720p`; `seedance-2.5` `aspectRatio: "adaptive"` defaults to `9:16`; durations outside `4–15s` (`hailuo-h3`) or `5–30s` (`seedance-2.5-pro-flat`) are rejected in `supports()`.
- Inline Base64 data URLs are supported up to a **32 MB** JSON request body (images/videos up to 20 MB, MiniMax audio up to 15 MB). Configure `publicAssetUrl` for larger reference videos.

## Links

- Pricing: https://seedvideo.space/pricing?utm_source=hypit
- Machine-readable API spec: https://seedvideo.space/docs.md
- Viral Video Remake Templates: https://seedvideo.space/templates?utm_source=hypit
- Standalone Agent Kit & PyPI MCP Server (`uvx seedvideo-mcp`): https://github.com/zuozhu625/seedvideo-agent-kit
