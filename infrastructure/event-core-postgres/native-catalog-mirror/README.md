# Catalog mirror plan

`catalog-mirror.ts`'s `buildCatalogMirrorProjectionHandlers` for native
runners, without a session or driver. A consumer's runner crate gives its
incumbent's options as a `Spec` (its four tables through `statements!`, the
item status transitions, `refreshProductSchemaOnItemPublished`,
`blueprintDraftStatusOnUpsert` and the optional `metadataRevised` and
`displayIdentityResolved` handlers). `Spec::plan` turns one fact into the
incumbent's steps: statements with the text node-postgres would bind, and the
item, blueprint, dimension and option refreshes that rebuild product schemas.
The consumer executes them on its own bound session.

- `src/sql.rs` holds the source's 24 statements with the tables as macro
  arguments; `tests.rs` re-derives each one, in order, from the TypeScript.
- `src/text.rs` follows `@chase-sets/localization/core` (`trim`,
  `normalizeLocaleCode`, a later locale replacing an earlier one in the order
  JavaScript reads the parsed `jsonb`).
- `src/schema.rs` rebuilds `buildVersionSchema`'s product schema from the
  rows the consumer reads.
- `src/measures.rs` reads Product Measure Publications as
  `@chase-sets/product-measures` does (`contracts/product-measures/publication.ts`):
  the part and completion checks, the stream identity check and the assembly
  of staged parts, digest included. It is the same module the Discovery market
  runner carries; that runner moves onto this one in a follow-up.
- `src/js.rs` copies the shared projection runner's `JSON.stringify` and
  `trim`, which this pure crate cannot depend on; each consumer's tests check
  that the two agree.

The refusals (`Refusal`) and their consequences (quarantine for the
incumbent's own throws, a group stall for shapes this port does not
reproduce) are listed in each consumer's README.