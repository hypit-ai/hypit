# Hypit Canvas

A Project Canvas owns media generation recipes, input links, card placement, Invocation attachments, and selected Publication outputs. It persists one `*.canvas.json` document.

- `@hypit/canvas` exports the document reader, serializer, revision transaction and Service.
- `@hypit/canvas/node` exports `createNodeCanvas` and `openNodeCanvas` for an open ProjectHost. Each open handle exposes board, node, catalog and history observations, revision transactions, quote, invoke, cancel, preview and adoption.

Card and input changes are atomic. Send `{ expectedRevision, commands }` using the revision from a board observation. Input values are literals, Project Media references, links to selected upstream outputs, or a list of these values for a list port. A recipe names its model by Capability Catalog id, such as `bytedance/seedance-2.5`; the model's descriptor owns its fields, and its protocol owns output types and request validation.

Invoking a card saves an attachment as the current run and starts one request in an explicitly selected Execution Environment. Passing the same Invocation ID again queries the attached address. Choose a completed output for downstream use with `result.select`. Explicit adoption creates a Project Media reference.

Models, their Canvas presentation and the Endpoints able to run them come from the Capability Catalogs of the Project's attached Execution Environments, which also supply execution capacity. The catalog observation lists them, and a node observation narrows its fields to the selected Endpoint's stated limits.

The owner resolves the current run to its first matching published file and saves that choice. Reopening performs the same check.
The history observation projects the individual files and run statuses across all attached invocations.
