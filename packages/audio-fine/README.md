# @hypit/audio-fine

Bundled official baseline audio processes and transitions for Hypit:

- **Gain (`gain`)**: Pre-FX decibel gain staging (`-60 dB` to `+24 dB`, animatable). For clip/track/bus output volume fades and automation, use first-class `<audio>` / `<track>` / `<audio-bus>` `gain` + `<animate property="gain">`.
- **Tone filter (`filter`)**: high-pass (low cut), low-pass (high cut), and band-pass (telephone) filters.
- **Parametric EQ (`eq`)**, **Compressor (`compressor`)**, **Limiter (`limiter`)**, **Reverb (`reverb`)**, **Denoise (`denoise`)**, **Loudness (`loudness`)**.
- **Sidechain duck (`duck`)**: compress a bus (such as music) by an auxiliary `sidechain` bus (such as dialogue).
- **Audio crossfade (`crossfade`)**: equal-power or linear overlap transition between adjacent audio items.
