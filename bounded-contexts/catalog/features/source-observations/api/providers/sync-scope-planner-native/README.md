# The plan of a Catalog sync scope

Given a scope, the accepted mappings of its record and the provider profile versions, this crate calculates which profile units take part, with what import each, and what keeps the others out. It asks no provider, reads no database and stores nothing. The caller brings the profiles in the order the profile store lists them, each with its ingestion unit key, and the coordinates of the sets the operator's extension names.

The result is the participation preview as a Catalog sync run keeps it: units with their import scope, profile digest, estimate and blockers, the estimate of all of them together, and the status.

A plan ends in one of three ways:

1. With a plan, which may say that the scope is blocked.
2. Refused, with the text for the operator, when the scope names no game or no record, or cannot be read.
3. `Asks`, with the unit, when a unit that would take part belongs to Scrydex. Its plan starts with the provider's own answer on the credits that are left, so the caller has to get that first. No caller does yet.

Provider rollout controls, credentials and transport diagnostics are not part of this plan. Its evidence of them is empty, as in every plan that is made without them.

## Evidence

`../sync-scope-planner-native-parity.test.ts` plans every seeded profile version over all games, kinds of record, mappings and choices of an operator with both runtimes, and compares the whole result. It runs with the path of the built example in `CATALOG_SYNC_SCOPE_PLANNER_BINARY`. `src/tests/text.rs` pins the TypeScript the rules come from.