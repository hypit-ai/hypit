# `@hypit/html-render-local`

Renderer-neutral local staging and supervision shared by Chromium and Electron `HtmlProgram` implementations. It
selects observable Artifacts, owns request-local directories and HTTP serving, supervises capture workers and joins
independently completed frames into one bounded ordered encoder stream. For timed Picture inputs it indexes the closed
selected stream, resolves exact sided observations to decoded frame ordinals, prepares Picture-interpreted PNGs under
bounded byte capacity and serves them into compiler-owned display slots. Chromium and Electron therefore consume the
same source pixels. It defines the capture backend contract but does not select either browser.

Reusable frame-capture pages open with an empty preparation range. An explicit URL-to-resource map serves their
selected local resources on demand without copying the whole Programme's media on each edit. These are live
resource references, like Studio source-frame reads; the caller replaces the Programme when its inputs change.
Standalone captures and video delivery still copy their selected resources into the request directory.
Each frame loads its own images and decodes its own video inputs when requested. Opening a preview therefore
does not wait for images used only later in the edit.

Source preparation indexes exact selected-stream timestamps first. It keeps ordinal sampling exact, avoids timestamp
seeking, and opens at most a 16-frame sequential decode window beginning at the first missing ordinal. Required frames
hold leases through HTTP delivery; nearby frames are soft prefetch and remain in a byte-bounded LRU working set. Probe,
decode demand and resident pixels are shared by HTML Sources that select the same resource, stream and Picture
interpretation. HTTP disconnects cancel pending source-frame demand and release any frame returned after the connection closed.

Automatic Chromium capture starts below its host-derived browser ceiling. Workers claim roughly one-second batches;
after stable batches the render compares measured production throughput and adds or retires workers only at a batch
boundary. Explicit numeric `workers` remains a fixed count, and short renders do not open browsers they cannot amortize.

Disposable browser workers own an invocation-local operating-system process tree. Cleanup terminates and confirms that
tree while its root PID is still owned by the worker; killing only the browser parent is insufficient because browser
helpers may retain inherited pipes and keep the caller alive after capture has completed.

`openHtmlPreviewLocally` owns one worker across content revisions, with one executing demand and one replaceable
pending demand. Worker `update` installs a versioned structured delta in the existing document. Cancellation settles
the demand and cancels page source fetching and painting without tearing down the worker; an operation deadline
recovers a stalled worker. Changed materialized picture state clears completed pictures; identical state after a draft
commit can reuse them. Source PNGs remain in a separate byte-bounded cache keyed by exact source interpretation,
sample and file version. The preview keeps one resource origin and stable, file-versioned artifact URLs.
`close` drains work and releases both caches. Independent measurement sessions reuse a page for missing intrinsic
sizes; they never execute visual setup/render or disturb the displayed preview.

Preview updates retain the prepared-source reader and its decode window when the immutable source plan, frame domain
and local source versions are unchanged. Changed DOM or effect records alone do not reopen source decoding.
