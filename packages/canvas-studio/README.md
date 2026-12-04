# Hypit Canvas Studio

Canvas Studio provides a browser board and a Product Session for a Project Canvas. The Hypit Application distribution registers its provider and HTTP adapter alongside NLE Studio. CLI commands and the browser access the same Canvas Service through the ProjectHost.

Canvas models come from the Capability Catalog of the Execution Environments connected to the Project; a Project
installs nothing to use them. The palette lists the active models whose protocol publishes one image, video or audio
output and that some connected Endpoint can run, and each model's fields follow the limits its Endpoint states. To add a model the bundled Catalog lacks, such
as one served locally, place its descriptor at `<Hypit data root>/capabilities/<vendor>/<model>.json` (on macOS,
`~/Library/Application Support/Hypit/capabilities/`) and bind an Endpoint that speaks its protocol.

```sh
hypit canvas create generation/opening.canvas.json --name "Opening"
hypit canvas open generation/opening.canvas.json
hypit canvas catalog generation/opening.canvas.json --json
```

## Working on the board

- **Create & browse**: Open a media category or **Project media** from the left tool rail. Both side panels and the reference library dialog share the same opaque neutral surface, search field, and neutral selection state. Drag models or assets onto the canvas, double-click or right-click empty space, or drop/paste media files directly onto the board.
- **Nodes & inline editing**: Click a card's title to rename it inline. Cards automatically adapt their aspect ratio to the active selected output (or the recipe's configured aspect ratio/size before generation, and a compact horizontal bar for audio); manual resizing via the bottom-right corner grip is preserved and can be reset from the node context menu.
- **Previews & Lightbox**: Hover video cards for muted playback with a duration badge, or select a video card for lightweight custom controls. Audio cards render a custom waveform player. Double-click any node with media to open the full-screen Lightbox viewer.
- **Decoupled history & consistent composer**: Clicking any node consistently selects it and opens the anchored Composer below it. Generation history is decoupled from the Composer onto the node's top action toolbar (`< n/m >` quick switcher and expandable node history panel).
- **Unified two-tree node UI protocol**: Recipes keep flat `.canvas.json` `recipe.inputs` bindings, and each model descriptor declares two presentation trees — `surface` (`media`, `content`, `bar`) and `extended` (grouped single/multi-column rows) — choosing from finite standard controls (`textarea`, `select`, `segmented`, `toggle`, `switch`, `number` with optional randomize, `slider`, `text`, `multiline`, `color`, `readout`) evaluated against Schema `when`/`disabledWhen`/`overrides` rules.
- **Edges & connections**: Unselected references stay legible and dim gently when unrelated nodes are selected; active and selected edges highlight in accent with a layered transmission pulse. Clicking an edge selects it and shows a midpoint disconnect button (`×`) without opening the downstream Composer. Right-clicking an edge also offers locate and disconnect actions.
- **Context menus, deletion & shortcuts**: Right-click nodes, multi-selections, edges, or empty space for contextual actions including paste-at-cursor and upstream tracing. Deleting isolated nodes commits directly (undoable with `Cmd/Ctrl+Z`); deleting nodes referenced downstream opens the replacement confirmation dialog.
- **Credits & Project Media**: The Composer quotes the active recipe and displays credits-only estimates alongside the generate action. Generated outputs enter Project Media through explicit adoption and become available to NLE and other products via the shared Project Media catalog.
