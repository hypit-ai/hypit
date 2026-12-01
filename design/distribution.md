# Distribution of components, templates and media

> Status: current distribution design. Package activation, catalog offerings and package-shipped previews are
> implemented. The Distribution Index, package installation, template creation and library releases are designed
> here and not yet implemented. [Implementation state](#implementation-state) lists the difference.

## Purpose and authority

Hypit distributes three kinds of reusable work. Each enters a Project through its own seam, so each has its own
carrier and version rule.

| Distributed work | Enters a Project through | Carrier | Version rule | Afterwards |
| --- | --- | --- | --- | --- |
| Component package | installation and manifest activation | npm release | semver and the Project lockfile | stays a dependency that the Project updates explicitly |
| Project template | Project creation | skeleton archive and media archive | immutable published snapshot | the created Project owns every file |
| Published media | Media adoption | stored object | none | the adopted Asset belongs to the Project |

A Distribution Index lists this work for browsing. The authorities stay separate:

- a package author and the npm registry own the bytes and versions of a release;
- the Project owns what it installs, activates and offers through `package.json`, its lockfile and
  `hypit.project.json`;
- the index publisher owns which releases are listed and how they are presented;
- a template publisher owns the bytes of each published snapshot.

The index has no authority over a Project. An index entry becomes a Project fact only through an explicit
installation, creation or adoption started by a user, Agent or project program.

## What a Project needs locally

An NLE occurrence names its implementation by `(package, symbol)`. Preview and delivery execute that package's
render contribution, and the Inspector uses its authoring contribution. Every package that a Project's documents
reference is therefore installed in that Project and resolved from its own dependencies.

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

A release ships a poster and an optional motion preview for each offering at the package-relative paths its
catalog declares. The release build produces them. It materializes the offering on a standard stage, which is a
small Project with sample media for Process, Adjust and Transition offerings, and runs the package's own render
contribution through the compilation and local execution used for preview and delivery. A preview therefore
shows what the offering renders. Previews are build outputs of the release and stay out of source control.

## Distribution Index

The Distribution Index is one finite published document. It lists:

- component package releases, each with its npm name, exact version, installed size and the presentation of
  every offering: ID, kind, titles by locale, library tab and subcategory, and preview addresses;
- project templates, each with its presentation, its required packages and the address, byte size and SHA-256
  of its two archives;
- published media, each with its presentation and stored object.

The package module remains the one place where an author declares an offering. The index build loads the listed
release's `hypitPackage` module and projects the facts it declares. The owner of an offering kind supplies that
projection. For the NLE kinds, the NLE Studio catalog contract computes the library tab and subcategory with the
rules its Host applies to installed offerings. A preview address names a file inside the exact listed release,
served by an npm file mirror or by the publisher's storage.

Listing is a publisher decision backed by verification. An index is built for one Hypit release line. Its build
installs each candidate release beside that line's contract packages, loads the module, validates its
contributions and catalog through the current owner contracts and renders its previews. A release that fails is
not listed. An index lists one version of each package, the newest that verifies. A distribution selects the
index built for its own release line, so every entry a Host presents has been verified against the contracts
that Host runs.

ApplicationHost deployment configuration selects the index address, as it selects Execution Environments. The
ApplicationHost reads the index into the per-user rebuildable cache and exposes it as an Application-scope
Observation to Application Home, Product Sessions, CLI and Agent callers. Without a network it serves the cached
copy. With no index, creation surfaces show the Project's own offerings and the bundled templates.

The index is an unversioned `hypit.distribution-index` document. Its Reader validates the current shape.

## Acquiring an offering

A creation surface shows two groups in each library tab:

1. the offerings selected by the Project manifest, which form the Project's own shelf;
2. available offerings, which are index entries the Project has not selected.

Acquiring an available offering is explicit and takes one of two paths.

**The package is already activated.** One Project manifest Command adds the offering ID to that package's
selection. It needs no network and no package-manager work.

**The package is not installed.** The caller starts a Project package installation Action:

1. the package manager adds the exact listed version as a direct dependency and updates the lockfile;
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
same Action without a manifest change. Opening a Project installs nothing.

An installation only adds to the Package Environment, so existing symbols, contributions and resource addresses
keep their identity in the next generation. Updating or removing a dependency is an explicit package-manager
Action whose Package Environment takes effect when the Project is next opened.

The package manager's content-addressed store shares bytes among the Projects on one machine. Installing a
release that another Project already uses completes without a download, and every Project retains its own
reproducible selection.

Package-manager execution is a port that the distribution supplies to the Node ProjectHost. The default
distribution carries its package manager, so an author needs no separate toolchain.

### Registry selection

The npm registry address is deployment configuration of the distribution's package manager. The default
distribution offers the official registry and a mainland China mirror, and an author can switch between them.
The Project lockfile records integrity without download addresses, so one Project installs from either.

A mirror serves a new release only after it synchronizes. The library release build requests that
synchronization after publishing, and an index lists a version once the registries its distribution selects
serve it. A mirror can limit the size of a package version, and resource packages stay within that limit. The
index, template archives and published media use storage reachable from the regions the distribution serves.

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

Installed dependencies, `.hypit/` and delivery outputs are not part of a template. The index entry records each
archive's address, byte size and SHA-256, and creation verifies both archives. This integrity belongs to
transport. Media Asset documents carry no content hash, as the
[Media owner](media.md#direct-file-editing-and-observation) defines.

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

1. fetches and verifies the skeleton archive and writes it to the destination;
2. writes the display name into the Project manifest;
3. installs the dependencies selected by the template's lockfile, without changing the lockfile;
4. fetches and verifies the media archive and extracts it;
5. opens the Project and returns its lease.

The Action owns the destination until it completes. A failed or cancelled creation removes what it wrote. The
Media owner reconstructs its Catalog from the extracted `media/` manifests when the Project opens.

The distribution carries a template for a blank Project together with the package releases its lockfile
selects, so creation works without a network. Bundled and index-listed templates use the same Action.

## Published media

Stock footage, music and sound effects are bytes without dependency or version meaning. They live as stored
objects, and the index lists their presentation. Published media enters a Project through the Media owner's
[adoption Action](media.md#media-adoption-and-file-actions): the caller downloads the selected object into
request staging and adopts that file. The result is an ordinary Project Media Asset.

## Repository layout

Distributed content lives in this repository beside the framework. A contract change and the components that
follow it land in one change, and one contribution path serves framework and library.

| Location | Holds |
| --- | --- |
| `packages/` | Hypit releases, including the base component packages that evolve with the contracts |
| `library/` | official component packages beyond the base set, template skeletons, the index source, and the preview and index builds |
| `examples/` | small Projects that exercise production paths |

Git retains every committed byte in its history, so source control holds text. Previews, covers, template media
and other binary or generated files are release outputs or stored objects. A size ceiling on committed files
enforces this in the repository's checks.

`library/` is self-contained. It reaches the framework through package names and never through relative paths,
so it can move to its own repository together with its history. That move becomes justified when library
contributions obscure framework work, when library content needs its own visibility or permissions, or when
stable contracts make library content build against published Hypit releases.

A third-party author publishes from their own repository to npm under their own scope and requests listing by
adding the package name to the index source. Third-party listing opens once the component contracts carry a
compatibility promise.

## Source and release shape

```text
@hypit/project        index Reader, offering presentation shape, template archive layout, manifest Commands
@hypit/project/node   package-manager port, installation Action, archive verification and extraction
@hypit/application    index selection, cache and Observation; Project creation Action
@hypit/nle-studio     library tab and subcategory of the NLE offering kinds; available-offering cards
@hypit/hypit          selects the index address, the package manager and the bundled blank template
```

These responsibilities join existing releases because they share those releases' owners and lifecycles. The
index build and the preview build are library tooling that consumes the same public contracts.

## Implementation state

Implemented:

- manifest activation, and loading of each activated package's `./hypit` module from the Project's installed
  dependencies;
- catalog offerings with titles, localization, subcategories and package-shipped poster and motion previews,
  which NLE Studio projects through Session resources;
- a Package Environment loaded once when the ProjectHost opens.

Not yet implemented:

- npm releases of component packages. `@hypit/picture-effects`, `@hypit/caption-fine`, `@hypit/audio-effects` and
  `@hypit/studio-components` are workspace packages inside `examples/` that link to this checkout;
- the preview build for offerings;
- the Distribution Index document, its build and its Application Observation;
- the Project package installation Action, registry selection, the manifest Commands and Package Environment
  generations;
- template archives and the Project creation Action;
- `library/` and the committed-file size check;
- published media listing and its download-then-adopt path.
