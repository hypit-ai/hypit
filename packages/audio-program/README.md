# `@hypit/audio-program`

Renderer-facing continuous Audio Programme. It closes media sources, exact placement and mappings, mixing and portable
process programmes under one output sample rate. It contains no NLE Track or video-frame clock.

A Composition node reads a child Audio Programme at the same sample rate and channel count. Its mapping selects a
visible window on the original read clock, then maps that clock to the child mix. The child resolves its own sources
and processes before the parent reads it. The original read clock anchors pitch-preserving processing when the
parent requests separate portions of one occurrence.
