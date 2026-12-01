# `@hypit/html-video-local`

Operating-system implementation of `HtmlVideoExecutor` for already lowered `HtmlVideoDeliveryPlan` values. It owns
request-local temporary resources, the explicitly selected HTML backend, AudioProgram execution and muxing. Action
handles and Project paths belong to the calling delivery Service.

The Executor reports available browser runtimes. A prepared execution binds the selected runtime for measurement
and capture before the caller compiles the NLE document. The result reports the actual capture and H.264 encoder.
Electron acceleration failures can retry with the same runtime's frame-buffer backend and `libx264`.

Application distributions may construct one operating-system Executor and inject it into several delivery Services so
they share tool selection, readiness checks and a bounded cache of exact frame indexes for unchanged videos.
FFmpeg and browser processes are invocation-local children owned by that Executor.
