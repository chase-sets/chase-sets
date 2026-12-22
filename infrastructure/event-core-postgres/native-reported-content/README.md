# Reported content facts

The Rust port of `contracts/event-core/public-event-payloads/platform-operations.ts`'s
closed reader of an operator's recorded moderation action,
`parsePlatformOperationsReportedContentActionRecordedPayload` (`action_recorded`),
with the typed id and instant checks it shares with the other closed payload
readers. The native runners that act on such a fact share it: Platform
Operations' reported content queue and Marketplace's review moderation
reaction. Its tests pin the contract's text, so a change there fails here until
it is mirrored.

A record the incumbent's reader throws on is `Unread::Refused`, which each
runner turns into its own quarantine. A time before the year 1000 is
`Unread::Time`: the two readers differ on the first century and no producer
writes either, so a runner stalls on it.

It has no database client and no runtime of its own.
