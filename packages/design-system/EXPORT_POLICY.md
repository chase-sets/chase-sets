# Design-System Export Policy

The root design-system entrypoint is a public API, not a parts bin. Every runtime export has a
production user. `scripts/check-design-system-dead-exports.mjs` checks it.

- An export that no page and no other part of the package uses is deleted, with its tests, what these
  documents say about it and its entry in `COMPONENT_DOCS_BASELINE.json`. Nothing is kept for a screen
  that might want it later: git history has it.
- An export that only the package itself uses is listed in the guard with the part that uses it. The
  guard does not check that part, so a change that removes it removes the entry too.
- An export read another way, such as a brand asset a script renders, is listed with that reason.
- Every export has a comment above it whose first sentence says what it is for.
  `scripts/check-design-system-component-docs.mjs` fails without one.

The guard fails on entries for exports that are gone or that a page now uses, and on blank reasons. The
generated [Component Index](COMPONENT_INDEX.md) lists the purpose of each export with a page that uses it or
the reason it stays.
