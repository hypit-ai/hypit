# `@hypit/html-electron-local`

Electron implementations of `HtmlCaptureBackend`. Both offscreen workers evaluate the same `HtmlProgram` and enable
HTML-in-Canvas for Picture Alpha compositing. The encoded-stream worker sends GPU textures to a WebCodecs H.264
encoder and uses FFmpeg to close the encoded stream as MP4. The frame-buffer worker captures PNG frames.
The caller explicitly supplies the Electron executable.

On macOS, both workers reuse an executable already configured for background launch. For a regular Electron app
bundle, they share a prepared copy in `~/Library/Caches/Hypit/electron-headless/`. The executor validates the copy
before publishing it and logs a warning if preparation fails and it falls back to the supplied executable.
