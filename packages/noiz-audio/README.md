# `@hypit/noiz-audio`

Exact model contracts and SVML Surfaces for [Noiz](https://docs.noiz.ai/api-documentation/text-to-speech) speech, voice
design, voice cloning, sound effect and music generation.

The package owns six exact audio generation capabilities:

- `noiz-text-to-sound` generates a sound effect from a text prompt (`POST /v1/text-to-sound`);
- `noiz-tts` synthesizes speech from text with a Noiz `voice_id` (`POST /v1/text-to-speech`);
- `noiz-voice-clone` synthesizes speech in one request from a reference audio sample (`POST /v1/text-to-speech`, `save_voice=false`);
- `noiz-voice-design` generates voice previews from a description or picture (`POST /v1/voice-design`),
- `noiz-yue2-music` generates a vocal song with YuE2 from a style prompt and lyrics (`POST /v1/text-to-music`);
- `noiz-yue2-cover` generates a YuE2 cover of a source audio track with new lyrics and style (`POST /v1/text-to-music/cover`).

It contains no API URL, credential, polling, retry or wire encoding. A Runtime Provider maps these
declared ports onto the Noiz HTTP API. Every model returns the shared `GeneratedAudioSet`, and each
author Surface publishes its primary audio Artifact as `<id>.audio`.

```xml
<import as="noiz" from="@hypit/noiz-audio@1"/>

<noiz:SoundEffect id="rain" prompt={rainPrompt} duration="8" output-format="wav"/>

<noiz:Music
  id="theme"
  prompt={stylePrompt}
  lyrics={songLyrics}
  vocal-gender="Female"
  lyric-timestamps="true"/>

<noiz:MusicCover
  id="cover"
  source-audio={original.audio}
  lyrics={newLyrics}
  music-description={coverPrompt}
  melody-adherence="main_melody"
  vocal-gender="Male"/>
```

## SoundEffect (`noiz-text-to-sound`)

- `prompt`: required Text reference, 1 to 500 characters, non-whitespace.
- `duration`: optional number from 1 to 30 seconds (defaults to 10; billing rounds up to whole seconds).
- `output-format`: optional `wav` or `mp3` (defaults to `wav`).

## Tts (`noiz-tts`)

- `text`: required Text reference, 1 to 5,000 characters, non-whitespace.
- `voice-id`: required Noiz voice ID.
- `model-id`: optional `v1`, `v2`, or `v3`. For `v3`, use a voice ID linked to reference audio.
- `output-format`: optional `wav` or `mp3` (defaults to `wav`).
- `speed`, `duration`, `target-lang`, `quality-preset`, `similarity-enh`, `emo`, `trim-silence`: optional synthesis controls.

The package exports `noizBuiltinVoices` with the IDs, names, and styles of the built-in
voices listed in [Noiz’s guest TTS documentation](https://docs.noiz.ai/api-documentation/guest).
Use the ID of the desired voice as `voice-id`.

| Voice ID | Language | Noiz name | Style |
| --- | --- | --- | --- |
| `95814add` | en | Educational Science Narration Male | Neutral adult male science narration |
| `5a68d66b` | en | The Healer (Serena) | Calm, empathetic young female voice |
| `a845c7de` | en | The Naturalist (Soren) | Calm, empathetic middle-aged male voice |
| `883b6b7c` | en | The Mentor (Kai) | Upbeat, excited young male voice |
| `0e4ab6ec` | en | The Mentor (Maya) | Calm, empathetic young female voice |
| `3b9f1e27` | zh | 科技达人（小明） | Upbeat young male voice for technology and social video |
| `b4775100` | zh | 悦悦｜社交分享 | Cheerful young female voice for social video |
| `ac09aeb4` | zh | 阿豪｜磁性主持 | Calm young male host voice |
| `87cb2405` | zh | 建国｜知识科普 | Calm middle-aged male voice for educational narration |
| `77e15f2c` | zh | 情绪抚慰者（婉青） | Calm, empathetic young female voice |
| `063a4491` | ja | 販売員（なおみ） | Female sales associate voice |
| `4252b9c8` | ja | 落ち着いた女性 (おちついたじょせい) | Calm young female voice |
| `578b4be2` | ja | 熱血漢（たける） | Intense young male voice for games and social video |
| `f00e45a1` | ja | 旅人（かいと） | Calm young male narrator |
| `a9249ce7` | ja | 安らぎ（みなと） | Calm young male voice for podcasts and education |

## VoiceClone (`noiz-voice-clone`)

- `text`: required Text reference, 1 to 5,000 characters, non-whitespace.
- `voice-reference`: required WAV, MP3, or M4A audio Resource at least 3 seconds long and at most 25 MB.
- `model-id`, `output-format`, `speed`, `duration`, `target-lang`, `quality-preset`, `similarity-enh`, `emo`, `trim-silence`: optional synthesis controls matching `Tts`.

## VoiceDesign (`noiz-voice-design`)

```xml
<noiz:VoiceDesign id="narrator" description={voiceBrief}/>
<noiz:VoiceClone id="line" text={lineText} voice-reference={narrator.audio}/>
```

Supply `description` (a Text reference with 20 to 1,000 characters), `picture` (an image Resource), or both.
Optional `guidance-scale` accepts 0 to 100 and defaults to 5. Optional `loudness` accepts -1 to 1
and defaults to 0.5. Noiz chooses the preview text and the Surface exposes the primary preview
as `<id>.audio`.

## Music (`noiz-yue2-music`)

- `prompt`: required Text reference describing song style.
- `lyrics` / `lyrics-prompt`: exactly one must be provided; mutually exclusive. YuE2 does not support instrumental-only generation.
- `abc`: optional Text reference carrying a non-blank ABC score (up to 64,000 characters); cannot be combined with `cot="off"`.
- `cot`: optional `full`, `melody`, or `off` (defaults to `full` when `abc` is supplied, otherwise `off`).
- `title`, `tags`, `negative-tags`: optional literals.
- `vocal-gender`: optional `Male` or `Female`.
- `lyric-timestamps`: optional `true` or `false` (defaults to `false`).

## MusicCover (`noiz-yue2-cover`)

- `source-audio`: required audio Resource (`mp3`, `wav`, `flac`, `m4a`, `aac`, or `ogg`, at most 100 MB).
- `lyrics`: required Text reference.
- `melody-adherence`: required `high` (full score) or `main_melody` (melody only).
- `music-description` (Text reference) / `style` (literal): at least one must be provided.
- `title`, `vocal-gender`, `lyric-timestamps`: optional attributes matching `Music`.

[Noiz Developer API reference](https://developers.noiz.ai/openapi.yaml)
