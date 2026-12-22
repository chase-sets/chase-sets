# Review scoring facts

The Rust port of `contracts/event-core/review-scoring-facts.ts`'s two
normalizers, `normalizeMarketplaceReviewSubmittedScoring` (`submitted`) and
`normalizeMarketplaceReviewScoringFact` (`fact`). The native runners that
project review scoring share it: Marketplace's review runner, Checkout's
seller accounts runner and Discovery's market runner. Its tests pin the
contract file, so a change there fails here until it is mirrored.

It has no database client and no runtime of its own.
