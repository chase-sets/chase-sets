# Component Contracts

The design-system root export is a public API. Every retained export has two
parts of documentation:

1. A one-line purpose comment immediately above the exported declaration. The
   generated [Component Index](COMPONENT_INDEX.md) publishes that sentence.
2. A contract class, determined by the source module, that defines the
   responsibilities a caller can rely on.

## Contract classes

| Source | Contract | Caller owns |
| --- | --- | --- |
| `primitives/` | Composition primitive. It accepts layout or typography inputs and does not invent workflow state. | Data fetching, loading/error/empty state, and page-level focus. |
| `components/` | Interface component. It owns its local semantics, keyboard behavior, and exposed ARIA state. | Business decisions, remote data, and page navigation. |
| `patterns/` | Workflow pattern. It composes primitives and components for a recognizable task. | Authorization, command submission, and domain copy. |
| `theme/` | Theme/token API. It exposes stable semantic values or providers. | Persistence, request identity, and user preference policy. |
| `brand/` | Brand asset API. It renders approved identity assets without adding product claims. | Alt text context, placement, and surrounding disclosure. |
| `icons/` | Icon API. It renders decorative or explicitly labelled symbols. | Meaning, accessible naming, and interaction semantics. |
| `utils/` | Design-system utility. It performs deterministic formatting or class resolution. | Side effects, network access, and state ownership. |

## State and interaction rules

- **Composition:** exported props describe slots and semantic intent. Callers do
  not reach into a component's internal class names.
- **Density and elevation:** use the exported size, density, surface, and tone
  props. Route CSS must not recreate these with raw colors or arbitrary spacing.
- **Focus:** a component that opens a surface owns focus entry and return. A
  component that only renders content must not autofocus or steal focus.
- **Loading:** asynchronous components expose a stable loading state with
  `aria-busy` or a labelled status. Loading must not look like an empty result.
- **Empty and error:** data-bearing components expose explicit empty and error
  slots or use the shared state components. Errors remain actionable and never
  masquerade as success.
- **Live regions:** the component that owns a changing status owns `aria-live`.
  Parents must not nest competing live regions.
- **Sticky behavior:** sticky action bars and headers belong to workflow
  patterns. Their scroll clearance uses shell tokens, including safe-area
  insets, rather than fixed route-local pixels.
- **Responsive collapse:** components expose the semantic collapsed/expanded
  state; callers provide content, not breakpoint-specific duplicate markup.
- **Motion:** transitions respect the reduced-motion setting and never gate the
  underlying action or no-script path.

## Documentation ratchet

`COMPONENT_DOCS_BASELINE.json` records the public exports that existed when
this contract was introduced. New root exports must add a purpose comment and
must be added to the baseline in the same change. The guard rejects an
undocumented export instead of allowing the generated index to fall back to a
generic sentence. Existing entries remain reviewable through the component
index and the dead-export policy; they are not silently treated as complete.
