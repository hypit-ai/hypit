# Distribution of components, templates and media

> Status: current distribution design. Package activation, catalog offerings and previews read from the package
> directory are implemented. The Distribution Index, Distribution Storage, the release store, offering
> acquisition, template creation and library releases are designed here and not yet implemented.
> [Implementation state](#implementation-state) lists the difference.

## Purpose and authority

Hypit distributes three kinds of reusable work. Each enters a Project through its own seam, so each has its own
carrier and version rule.

| Distributed work | Enters a Project through | Carrier | Version rule | Afterwards |
| --- | --- | --- | --- | --- |
| Component package | installation and manifest activation | npm release with its stored files | semver and the Project lockfile | stays a dependency that the Project updates explicitly |
| Project template | Project creation | skeleton archive and media archive | immutable published snapshot | the created Project owns every file |
| Published media | Media adoption | stored object | none | the adopted Asset belongs to the Project |

A Distribution Index lists this work for browsing. The authorities stay separate:

- a package author owns the files and versions of a release, which the npm registry and Distribution Storage
  serve;
- the Project owns what it installs, activates and offers through `package.json`, its lockfile and
  `hypit.project.json`;
- the index publisher owns which releases are listed and how they are presented;
- a template publisher owns the bytes of each published snapshot.

The index has no authority over a Project. An index entry becomes a Project fact only through an explicit
installation, creation or adoption started by a user, Agent or project program.

## Host operations and callers

The long-lived local backend performs distribution. The ApplicationHost holds what one user's machine shares:
the selected index address, storage origin and registry, the index copy, the release store and the release file
cache. Each ProjectHost performs the changes to its own Project. Every distribution operation is a Host
operation with one meaning:

| Operation | Form | Scope | Result |
| --- | --- | --- | --- |
| Observe the index | Observation | ApplicationHost | listed releases, library sections, templates and published media, with the time the copy was fetched |
| Refresh the index | Action | ApplicationHost | the published index replaces the copy |
| Prepare releases | Action | ApplicationHost | listed releases enter the release store |
| Fetch a release file | Action | ApplicationHost | one release file as a readable resource |
| Acquire an offering | Action | ProjectHost | the Project depends on the release and selects the offering |
| Change the offering selection | Command | Project manifest | an offering joins or leaves the Project's selection |
| Create a Project from a template | Action | ApplicationHost | a new Project Boundary |

These follow the [Host operation forms](host-backend-api.md#operation-forms). NLE Studio, Application Home, a
Desktop shell, the CLI and Agent integrations are equal callers of them. A creation surface is a projection. It
presents the Observations as tabs, sections and cards, and it starts the Actions that a terminal or Agent caller
starts. It holds no index, store, cache or acquisition state. A caller without a visual Surface browses,
prepares, acquires and creates with the same results, and each operation has a terminal command with the same
inputs and result.

## What a Project needs locally

An NLE occurrence names its implementation by `(package, symbol)`. Preview and delivery execute that package's
render contribution, and the Inspector uses its authoring contribution. Every package that a Project's documents
reference is therefore installed in that Project and resolved from its own dependencies. The installation takes
its bytes from the machine's [release store](#release-store).

Work the Project does not use needs only a presentation: a title, a place in the library and a preview. Those
facts come from the index and from remote preview files. Browsing installs nothing, and a Project edits,
previews and delivers its installed work without the index.

## Component package releases

A component package follows the [package contract](package-architecture.md#component-package-contract). One
release carries several symbols and offerings that share an owner, a lifecycle and a weight. The package is the
unit of installation and the offering is the unit of browsing.

Package boundaries follow selection and weight:

- offerings defined by code, such as text styles, transitions, animations, filters and shapes, share one package
  per theme because their installed size is small;
- offerings that need heavy resources, such as image sets, LUT collections, fonts or audio, use their own
  packages, so an author downloads those bytes only on choosing them;
- a component written for one production stays in that Project's `packages/` and becomes a release when another
  Project needs it.

A release carries a poster and an optional motion preview for each offering at the package-relative paths its
catalog declares. The release build produces them. It materializes the offering on a standard stage, which is a
small Project with sample media for Process, Adjust and Transition offerings, and runs the package's own render
contribution through the compilation and local execution used for preview and delivery. A preview therefore
shows what the offering renders. Previews are build outputs of the release and stay out of source control.

## Release files

A component package release is one set of files under one package name and version. Besides code it can carry
the previews of its offerings and the stills and data its components present, such as the photographs of a
framed-picture component. Each file has one identity:

```text
package name + release version + package-relative path
```

The catalog, a render contribution and every other consumer name a file by its package-relative path. The same
identity is the file's storage address and its cache location. A file has no other name.

A release delivers each file in one of two ways:

| Delivery | Holds | Reaches the machine |
| --- | --- | --- |
| npm tarball | package code and small resources | with package installation |
| Distribution Storage | previews and media | when a caller first uses the file |

Delivery is a publishing decision of the release and leaves every reference unchanged. A project-authored
package keeps all of its files in its own directory, where its author changes them freely.

### Distribution Storage

Distribution Storage serves a release file at:

```text
<storage origin>/<package name>/<release version>/<package-relative path>
```

The storage origin is deployment configuration of the distribution, like the registry address. The default
distribution names a route on the official Hypit site, and that route forwards to wherever the files are
currently kept. Packages, the index and Project files contain no storage location, so storage can move and
regional origins can be added without publishing any release again.

A published address always serves the same bytes. The publishing tool refuses to replace a file at an existing
address, and a changed file is published under a new release version. A cached file therefore never needs to be
fetched again.

Distribution Storage holds the files of index-listed releases. Any other package delivers all of its files in
its tarball.

### Resolution and cache

The Host resolves a release file in this order:

1. the package's installed directory;
2. the per-user release file cache;
3. Distribution Storage, whose response enters the cache when the transfer completes.

The release file cache is per-user rebuildable data, shared by every Project on the machine and laid out by the
same identity. Fetching a stored file is an Action of the cache. It is observable and cancellable, and callers
requesting the same file share one transfer. Without a network, cached files resolve and other stored files
report as unavailable. A browsing surface reads the previews of a listed release through the same cache before
any Project installs that release.

Package code performs no network access. A package names files and the Host obtains them:

- an offering names its preview files and the files its creation recipe uses;
- a render contribution names the package files a visual uses, and the delivery compiler resolves them into the
  visual's dependencies in the preparation that resolves Media and fonts.

Callers request files when they use them:

| Moment | Files requested |
| --- | --- |
| A creation surface shows a card | the offering's poster, and its motion preview on hover |
| An author acquires an offering or starts dragging its card | the files its creation recipe uses |
| Preview or delivery compiles a Composition | the files its placed occurrences use |

Opening a Project requests no release file. A file that cannot be obtained produces a diagnostic naming the
package, the release version, the path and the referring offering or Item.

## Distribution Index

The Distribution Index is one finite published document. It lists:

- component package releases, each with its npm name, exact version, installed size and the presentation of
  every offering: ID, kind, titles by locale, library tab and preview paths;
- library sections: for each tab of a creation surface, an ordered list of sections. A section has an ID, titles
  by locale and an ordered list of the listed offerings or published media it shows;
- project templates, each with its presentation, its required packages and the address and byte size of its
  two archives;
- published media, each with its presentation and the address of its stored object.

An address in the index is relative to the storage origin.

The package module remains the one place where an author declares an offering. The index build loads the listed
release's `hypitPackage` module and projects the facts it declares. The owner of an offering kind supplies that
projection. For the NLE kinds, the NLE Studio catalog contract computes the library tab with the rules its Host
applies to installed offerings. A preview path names a [release file](#release-files) of the exact listed
release.

The index source states the publisher's decisions: which releases, templates and media are listed, and the
sections of each tab with their order. The index build requires every listed offering to appear in at least one
section, and every section to hold only entries of its own tab.

Listing is a publisher decision backed by verification. An index is built for one Hypit release line. Its build
installs each candidate release beside that line's contract packages, loads the module, validates its
contributions and catalog through the current owner contracts and renders its previews. A release that fails is
not listed. An index lists one version of each package, the newest that verifies. A distribution selects the
index built for its own release line, so every entry a Host presents has been verified against the contracts
that Host runs.

ApplicationHost deployment configuration selects the index address and the storage origin, as it selects
Execution Environments. The ApplicationHost keeps one copy of the index in the per-user rebuildable cache and
exposes it as an Application-scope Observation. Refreshing the index is an Action that a caller starts. It
fetches the published index, replaces the copy and invalidates the Observation for every connected caller. NLE
Studio starts a refresh when its library opens, and a CLI or Agent caller starts one explicitly.

A refresh changes what every caller can browse. It changes no Project: each Project keeps its locked versions
and its offering selection. Without a network the Host serves its copy. With no copy, creation surfaces show the
Project section and the bundled templates.

The index is an unversioned `hypit.distribution-index` document. Its Reader validates the current shape.

## Release store

The ApplicationHost keeps one package store for the user in the per-user rebuildable cache. Every Project
installation on the machine takes release bytes from this store, so the machine holds one copy of a release
version for all the Projects that depend on it. Each Project's `package.json` and lockfile select the versions
that Project uses.

Preparing releases is an ApplicationHost Action. A caller names index-listed releases, or the whole index, and
the Host fetches their npm tarballs into the store. Preparation changes no Project and fetches no stored release
file. Once a release is in the store, a Project's first installation of it needs no network.

The distribution carries the releases its bundled blank template selects, and the Host adds them to the store.
NLE Studio starts preparation of the listed releases when its library opens, and a CLI or Agent caller starts it
explicitly. An installation of a release that the store lacks fetches it from the selected registry.

## Library layout

A creation surface divides each tab into sections and shows them in one order, in the tab's navigation and in
its content:

1. the Project section, which lists the offerings the Project manifest selects, in manifest order. It holds the
   offerings of the Project's own packages and every offering the Project has acquired;
2. the index sections of that tab, in index order.

An index section keeps each listed offering in its indexed place and marks the offerings the Project has
selected. An offering the Project has not selected shows its indexed title and poster. Search covers every
section of the tab.

The Media tab follows the same order: the Project's Media first, then the index sections of published media.

The Project section is a projection of the Project's Package Environment, and the index sections are a
projection of the index Observation.

## Acquiring an offering

Acquiring an index offering is one ProjectHost Action. A creation surface starts it before it places a card the
Project has not selected, and a terminal or Agent caller starts it directly. The acquired offering joins the
Project section. Acquisition takes one of two paths.

**The package is already activated.** One Project manifest Command adds the offering ID to that package's
selection. It needs no network and no package-manager work.

**The package is not installed.** Acquisition performs a Project package installation:

1. the package manager adds the exact listed version as a direct dependency and updates the lockfile, taking
   the release from the [release store](#release-store) or, when the store lacks it, from the selected registry;
2. the Host resolves the `./hypit` export from the installed directory, imports it and validates the module and
   the requested offering through the current contracts;
3. one manifest Command records the activation with the requested offering ID;
4. the ProjectHost publishes the next Package Environment generation, and Product Sessions reread their catalog
   projections.

Only the requested offering joins the manifest selection. The package's other offerings stay available and take
the first path later. The [Project manifest](project-host.md#project-manifest) keeps its explicit selection of
packages and offering IDs.

A failure before step 3 leaves the manifest unchanged and reports the package and the failing step. A Project
serializes its package-manager Actions. Restoring a Project's declared dependencies from its lockfile is the
same installation without a manifest change. Opening a Project installs nothing.

An installation only adds to the Package Environment, so existing symbols, contributions and resource addresses
keep their identity in the next generation. Updating or removing a dependency is an explicit package-manager
Action whose Package Environment takes effect when the Project is next opened. A Project that already depends on
a listed package keeps its locked version, and an index offering that this version lacks reaches the Project
through such an update.

Package-manager execution is a port that the distribution supplies to the Node ProjectHost. The default
distribution carries its package manager, so an author needs no separate toolchain.

### Registry selection

The npm registry address is deployment configuration of the distribution's package manager. The default
distribution offers the official registry and a mainland China mirror, and an author can switch between them.
The Project lockfile records versions without download addresses, so one Project installs from either.

A mirror serves a new release only after it synchronizes. The library release build requests that
synchronization after publishing, and an index lists a version once the registries its distribution selects
serve it. A mirror can limit the size of a package version, and a release keeps its tarball within that limit by
delivering media from Distribution Storage.

The storage origin follows the same selection. A regional origin serves the same addresses, so the index,
release files, template archives and published media are reachable from the regions the distribution serves.

### Trust

Loading a package module executes its code in the Host process, and its render contribution runs in the capture
page. Creation surfaces therefore offer only index-listed releases. Any other npm package remains usable through
ordinary package-manager installation and an explicit manifest activation, which is the component author's path.

## Project templates

A project template is a published snapshot of a complete Project Boundary: its manifest and package files, owner
documents, project-authored packages, project programs, Media collection and a production guide. Creating a
Project from a template copies those files. The created Project owns them and records no template identity, and
a later template release changes no existing Project.

A template is published as two archives:

| Archive | Contents | Source |
| --- | --- | --- |
| Skeleton | `hypit.project.json`, `package.json`, the lockfile and workspace file, owner documents, `packages/`, project programs and the production guide | text files kept and reviewed in source control |
| Media | the `media/` collection and other binary project files such as fonts | objects supplied to the publisher's storage, never committed |

Installed dependencies, `.hypit/` and delivery outputs are not part of a template. Both archives live in
Distribution Storage, and the index entry records each archive's address and byte size. A published archive
address always serves the same bytes, and a changed template is published as a new snapshot at a new address.

Every dependency of a template resolves from the npm registry or from a workspace package inside the template.
Project-authored packages in its `packages/` are copied with it and remain ordinary project source for the new
author to change. A component that several templates need becomes a component package release, and those
templates depend on it.

The production guide is the template's root `README.md`. It tells an author or Agent which media are
placeholders, which documents hold the script and which project programs rebuild the edit. An Agent integration
reads it as the working instructions of the created Project.

The index presents a template through its own delivery. Its cover and preview video are an export of the
template, stored with the publisher.

### Creating a Project from a template

Creating a Project Boundary is an explicit ApplicationHost Action. The caller selects a template, a display name
and a destination that does not exist or is empty. The Action:

1. fetches the skeleton archive and writes it to the destination;
2. writes the display name into the Project manifest;
3. installs the dependencies selected by the template's lockfile, without changing the lockfile;
4. fetches the media archive and extracts it;
5. opens the Project and returns its lease.

The Action owns the destination until it completes. A failed or cancelled creation removes what it wrote. The
Media owner reconstructs its Catalog from the extracted `media/` manifests when the Project opens.

The distribution carries a template for a blank Project together with the package releases its lockfile
selects, so creation works without a network. Bundled and index-listed templates use the same Action.

## Published media

Stock footage, music and sound effects are bytes without dependency or version meaning. They live as stored
objects in Distribution Storage, and the index lists their presentation. Published media enters a Project
through the Media owner's [adoption Action](media.md#media-adoption-and-file-actions): the caller downloads the
selected object into request staging and adopts that file. The result is an ordinary Project Media Asset.

## Repository layout

Distributed content lives in this repository beside the framework. A contract change and the components that
follow it land in one change, and one contribution path serves framework and library.

| Location | Holds |
| --- | --- |
| `packages/` | Hypit releases, including the base component packages that evolve with the contracts |
| `library/` | official component packages beyond the base set, template skeletons, the index source, and the preview and index builds |
| `examples/` | small Projects that exercise production paths |

Git retains every committed byte in its history, so source control holds text. Previews, covers, component and
template media and other binary or generated files are release outputs or stored objects. A size ceiling on
committed files enforces this in the repository's checks. A checkout obtains a library package's media from that
package's latest release, and the files stay untracked in the package directory.

`library/` is self-contained. It reaches the framework through package names and never through relative paths,
so it can move to its own repository together with its history. That move becomes justified when library
contributions obscure framework work, when library content needs its own visibility or permissions, or when
stable contracts make library content build against published Hypit releases.

A third-party author publishes from their own repository to npm under their own scope and requests listing by
adding the package name to the index source. Third-party listing opens once the component contracts carry a
compatibility promise.

## Source and release shape

```text
@hypit/project        index Reader, offering presentation shape, release file identity and resolution contract,
                      template archive layout, manifest Commands
@hypit/project/node   package-manager port, acquisition Action and its installation, installed-directory file
                      lookup, archive extraction
@hypit/application    index, storage-origin and registry selection; index copy with its Observation and refresh
                      Action; release store with its preparation Action; release file cache; Project creation
                      Action
@hypit/nle-delivery   package files as visual dependencies
@hypit/nle-studio     library tab of the NLE offering kinds; projection of the library layout
@hypit/hypit          selects the index address, the storage origin, the registry and the package manager;
                      carries the blank template and its releases; terminal commands for the operations
```

These responsibilities join existing releases because they share those releases' owners and lifecycles. The
index build and the preview build are library tooling that consumes the same public contracts.

## Implementation state

Implemented:

- manifest activation, and loading of each activated package's `./hypit` module from the Project's installed
  dependencies;
- catalog offerings with titles, localization, subcategories and poster and motion previews read from the
  installed package directory, which NLE Studio projects through Session resources;
- visual dependencies in the HTML Programme, which carry the stills of bound Media and resolved fonts;
- a Package Environment loaded once when the ProjectHost opens.

Not yet implemented:

- Distribution Storage, the storage origin and the release file cache;
- package files named by a render contribution or by an offering's creation recipe;
- npm releases of component packages. `@hypit/picture-effects`, `@hypit/caption-fine`, `@hypit/audio-effects` and
  `@hypit/studio-components` are workspace packages inside `examples/` that link to this checkout;
- the preview build for offerings;
- the Distribution Index document, its build, its Application Observation and its refresh Action;
- the release store and the preparation Action;
- library sections defined by the index, and the Project section. NLE Studio today lists a tab's subcategories
  from its own source, and an offering names one of them;
- offering acquisition with its package installation, registry selection, the manifest Commands and Package
  Environment generations;
- terminal commands for the distribution operations;
- template archives and the Project creation Action;
- `library/` and the committed-file size check;
- published media listing and its download-then-adopt path.
