# Design-System Export Policy

The root design-system entrypoint is a public API, not a parts bin. Every runtime export must
have a production consumer or an explicit reserve decision checked by
`scripts/check-design-system-dead-exports.mjs`.

Zero-consumer exports are retained only in one of these categories:

- **Reserve**: a named primitive or workflow surface that is intentionally available for the
  next adoption slice. Its allowlist reason includes the expected adoption/removal review.
- **Retired**: an export whose former consumer was removed with a deployable. It remains only
  while the retirement issue and deletion follow-up are active.

The generated `COMPONENT_INDEX.md` is the reference for purpose and current consumers. A new
zero-consumer export must not be added to the allowlist without a one-line reason, an owner or
follow-up issue, and a removal or adoption condition. When that condition is met, delete the
export and its allowlist entry in the same change.

The guard intentionally fails on stale entries, duplicate symbols, blank reasons, and exports
that become unclassified. This keeps the component library honest without forcing speculative
adoption of every reserve primitive.
