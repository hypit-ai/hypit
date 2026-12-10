# `@hypit/nano-banana`

Exact author/compute contracts and package-owned author Surfaces for Nano Banana 2, Nano Banana Pro and Nano Banana 3.

The model variants are separate endpoints with exact request validation. Their Surfaces project the
primary result to an ordinary image Artifact. The package contains no Provider selection, API key or
network execution. The selected Provider implements its exact capability.

Import the model variant you mean and connect prompt and references as ordinary graph edges:

```xml
<nano:Image id="draft" prompt={prompt} aspect-ratio="9:16" resolution="2K" output-format="png">
  <nano:Reference image={person.image}/>
</nano:Image>

<nano:ProImage id="final" prompt={finalPrompt} aspect-ratio="9:16" resolution="4K" output-format="png"/>

<nano:Image3 id="poster" prompt={posterPrompt} aspect-ratio="4:5" resolution="2K" output-format="png">
  <nano:Reference image={product.image}/>
</nano:Image3>
```

The Surface only lowers this syntax into the package's exact model request. It does not select a Provider.

Nano Banana 2 accepts prompts up to 20,000 characters, up to 14 references and its wider aspect-ratio
set. Nano Banana Pro accepts prompts up to 10,000 characters, up to eight references and the ratios
its exact model exposes; the two Surfaces do not share a guessed common request table.
Nano Banana 3 (`gemini-nano-banana-3`, released 2026-12-08) takes the same request as Nano Banana 2:
up to 14 references, the same 14 aspect ratios plus `auto`, and 1K, 2K or 4K. Its 8K output, custom
pixel sizes, transparent backgrounds, layers and upscaling are not part of this request.
