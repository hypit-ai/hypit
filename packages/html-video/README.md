# @hypit/html-video

Defines the platform-neutral execution contracts for frame capture and video delivery. A video plan contains
a closed HTML raster request, an optional Audio program and an optional exact output range. The Executor receives
the selected destination, renderer, cancellation signal and progress observer with the request.

`HtmlFrameExecutor.openPreview` opens a monitor-owned asynchronous session. `update` accepts immutable content with
a strictly increasing revision; `render` selects that revision, a strictly increasing sequence and an exact frame.
Superseded demands reject with AbortError without closing the session. `close` releases all owned work and resources.
Fixed-program `openCapture` remains the batch frame-reading contract for filmstrips and other finite consumers.

`measurePictures` receives independent closed visuals and returns their intrinsic extents in input order. It measures
markup and declared resources without executing setup/render; callers do not assemble a shared measurement document.

Interactive callers can own an `HtmlPictureMeasurements` session through `openMeasurements()`. Its `measure` calls
share the measurement page until `close()`. `measurePictures` remains a single-invocation convenience; the monitor's
measurement lifetime is explicit and does not depend on an idle timeout.
