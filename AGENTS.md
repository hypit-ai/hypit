# Hypit repository instructions

## System definition

Hypit is a federated, modular, local-first video production system. A local Project Boundary contains
independent owner documents, accepted media, project components and explicit references. Owner Services
open and edit those facts. Specialized Executors perform durable or platform-dependent Actions. Agent,
App, CLI, Bench and project programs are explicit callers and projections of those authorities.

## Authority and action

- Each author fact has one domain owner.
- A relationship describes value origin, placement or meaning.
- A user, Agent or explicit program starts every Invocation and Action.
- Canvas holds AIGC recipes, typed relations, Invocation attachments and explicit Publication selections.
- The language runtime and operating system provide ordinary control flow, concurrency, processes and file
  I/O.
- The embedded HypiHub Execution Runtime owns official cloud model capacity and recoverable Capability Invocations; local inference tools stay in the same local operator/tool layer as local FFmpeg.
- A completed recoverable Invocation closes typed outputs and owned resources as a Publication.
- A target owner accepts a Publication through an explicit adoption or materialization Action.
- NLE owns tracks, items, direct edit time, effects and audiovisual delivery.
- Scene, Media, semantic evidence and Feedback each preserve their own authoring and evaluation
  boundaries.
- Project-local `components/` (user-authored components and adopted official Pack components) are the primary
  runtime truth with zero `node_modules/`; npm and the project lockfile remain an optional escape hatch for
  external third-party dependencies.

## Project components and framework development

Hypit users are commonly component authors. Creating a component, Operator or other owner-specific
extension in a project's `components/` directory is ordinary video production. Changing its loading,
execution, versioning or current public contract is framework development.

Study and reuse installed capabilities when they fit. Create a project component when the work introduces a
new visual role, structure, behavior or semantic concept.

## Code and package decisions

For every change, identify:

1. the fact or Action owner;
2. its document, open-session or invocation lifetime;
3. its Service or Executor;
4. its callers and installation boundary;
5. its source and release shape.

An npm package represents an independent release, public-contract, ownership, selection, consumer,
platform-weight or deployment boundary. Responsibilities with one release owner and lifecycle remain source
modules inside that release unit.

Project loading follows explicit component/package selection from project `components/` (plus optional
package-manager installation when external npm dependencies are used). A missing package produces a precise
diagnostic containing the required package and referring owner object.

When a contract crosses package, process or deployment boundaries (configuration, asset serving,
error classification, capability flags or locality-scoped facts), define one shared source of truth
and wire every live producer and consumer through it. Do not export a guard, error classifier or
capability flag without connecting its runtime consumers, and do not forward host-local facts across
a remote boundary.

When abstracting over multiple backends or execution targets, keep the backend contract to minimal
orthogonal hardware primitives, unify portable IR and shared upper layers onto a single source of truth
without single-backend capability branches, and model the real resource lifetimes, irreversible
initialization constraints and failure boundaries of every supported backend without carrying over one
backend's implicit assumptions.

## Verification and documentation

Verify ordinary code changes through type checking, builds, direct inspection and the concrete
production path being changed rather than mock-only harnesses, synthetic schema assertion suites,
committed binary media fixtures, pixel snapshots or golden files.

Automated end-to-end verification in this repository runs black-box audiovisual render verification
through real production entrypoints (`ApplicationHost`, `ProjectHost`, NLE delivery and
`LocalRenderRuntime`). Render verification scripts synthesize minimal temporary inputs on demand,
delete temporary outputs after execution, and assert only observable output media facts (frame count,
dimensions, color metadata, non-black moving pixels) and deterministic runtime execution invariants
(such as decoder mode, reset count, bounded surfaces, Tier C process count, leaf rasterization count,
warm worker reuse and cache cleanup).

Match verification scope to the boundaries changed: cover every affected live entrypoint (such as
interactive preview, background workers and CLI), deployment boundary (local loopback, remote client
and trusted proxy) and explicit error propagation or runtime selection path. Keep static
architectural checks aligned with live layer, dependency and port boundaries; when removing or
refactoring a subsystem, migrate any check that still governs live boundaries instead of deleting it
without replacement.

Exact schemas and interfaces live beside their owner implementation. Public documentation describes
working product behavior. Git history preserves historical reasoning.

When a change spans structural refactoring, new backend or feature delivery and cross-package
wiring, land it in independently verifiable steps. Architecture changes update their owner boundary
and working product documentation only to match landed behavior; before closing a change, verify
that every new exported contract is consumed by its live callers and that documented invariants
match the code. Performance investigations remain explicit and temporary, with a stated production
question.

## Erase discarded architectures completely

The current authorities describe the only live architecture. Once a design, schema, command, owner split or
public name is replaced, erase its vocabulary and representation from current source, types, Readers,
serializers, adapters, diagnostics, examples and documentation. Historical reasoning belongs only in Git.

Do not practice architectural necromancy. Forward ghost compatibility includes conversion Readers, aliases,
fallback branches, adapters and copied fields that still accept or reconstruct a discarded model. Reverse
ghost compatibility includes branches, errors, documentation or other current artifacts that explicitly name
an obsolete model merely to reject it. Both give a dead architecture continuing authority over the new system.

A current Reader validates only the current schema. Unknown input fails through current structural rules,
without enumerating historical alternatives. When replacing an unreleased design, update all current producers,
consumers and documentation directly. Before completing the replacement, search the repository for its obsolete
identifiers and remove every remaining occurrence outside Git history.

Existing user changes take precedence. Remote publication, pull requests and archival actions require the
user's explicit request.
