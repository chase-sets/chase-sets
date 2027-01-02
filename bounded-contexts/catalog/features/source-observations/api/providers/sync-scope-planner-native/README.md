# The plan of a Catalog sync scope

Given a scope, the accepted mappings of its record and the provider profile versions, this crate calculates which profile units take part, with what import each, and what keeps the others out. It asks no provider, reads no database and stores nothing. The caller brings the profiles in the order the profile store lists them, each with its ingestion unit key, and the coordinates of the sets the operator's extension names.

The result is the participation preview as a Catalog sync run keeps it: units with their import scope, profile digest, estimate and blockers, the estimate of all of them together, and the status.

Where a scope names no units, one that asks the operator's extension for a set's products takes part only where the accepted mapping for the scope's language names a set the extension listed.

A scope that names units has only those. The plan for a set's own page (`plan_for_page`) has one more, as optional: the unit that asks the operator's extension for the set's cards, under the same condition. A mapping without a product line is of the game of its unit.

A plan ends in one of two ways:

1. With a plan, which may say that the scope is blocked.
2. Refused, with the text for the operator, when the scope names no game or no record, or cannot be read.

## Scrydex

Its requests are paid for, so a plan says how many an import takes, from what Catalog counted of the set. The caller plans once without counts, reads the ones that `scrydex::counts` names, and plans again with those that are current. Without one the estimate is not available, and says why.

Scrydex is not asked what is left of the account's credits. An estimate has `usageCheckState: "unknown"` and no credit diagnostic. A plan is not blocked by that; what may be spent is for the caller to decide before it asks for the import.

Provider rollout controls, credentials and transport diagnostics are not part of this plan. Its evidence of them is empty, as in every plan that is made without them.

## Evidence

`../sync-scope-planner-native-parity.test.ts` plans every seeded profile version over all games, kinds of record, mappings and choices of an operator with both runtimes, and compares the whole result. It runs with the path of the built example in `CATALOG_SYNC_SCOPE_PLANNER_BINARY`. `src/tests/text.rs` pins the TypeScript the rules come from.