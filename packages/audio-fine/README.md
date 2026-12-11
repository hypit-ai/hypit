# @hypit/audio-fine

Bundled official baseline audio DSP processes for Hypit:

- **Gain (`gain`)**: Pre-FX decibel gain staging (`-60 dB` to `+24 dB`, animatable). For clip/track/bus output volume fades and automation, use first-class `<present>` / `<track>` / `<bus>` `gain` + `<animate property="gain">`, and `<crossfade>` inside `<audio>` for cut crossfades.
- **Tone filter (`filter`)**: high-pass (low cut), low-pass (high cut), and band-pass (telephone) filters with animatable `frequency` and `width`.
- **Channel map (`channel-map`)**: stereo channel routing (`stereo`, `fill-left`, `fill-right`, `mono`, `swap`), L/R phase invert, and animatable stereo `width`.
- **Parametric EQ (`eq`)**, **Compressor (`compressor`)**, **Limiter (`limiter`)**, **De-Esser (`deesser`)** (with sibilance audition), **Denoise (`denoise`)**, **Loudness (`loudness`)**.
- **Reverb (`reverb`)** (animatable `mix`), **Delay (`delay`)** (delay time, feedback, damping, ping-pong stereo, animatable `mix`), **Pitch (`pitch`)** (semitone/cent pitch shift preserving duration).
- **Sidechain duck (`duck`)**: compress a bus (such as music) by an auxiliary `sidechain` bus (such as dialogue).
