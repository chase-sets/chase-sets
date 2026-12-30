# Reported content facts

The Rust port of two closed readers in
`contracts/event-core/public-event-payloads/platform-operations.ts`, with the
typed id and instant checks they share with the other closed payload readers:

- `action_recorded`, for an operator's recorded moderation action
  (`parsePlatformOperationsReportedContentActionRecordedPayload`). Platform
  Operations' reported content queue, Marketplace's review moderation reaction
  and Identity's profile redaction reaction read it.
- `listing_removal_directed`, for a Listing Removal Directive
  (`parsePlatformOperationsListingRemovalDirectedPayload`). Marketplace's
  listing moderation reaction reads it. The listing and the operator may have
  any id their owner can hold; only the action's must be a canonical ULID.

`support_request_id` (`parseSupportRequestId`) reads the support request that an
account's enforcement may cite: any id Platform Operations can hold.

Its tests pin the contract's text, so a change there fails here until it is
mirrored.

A record the incumbent's reader throws on is `Unread::Refused`, which each
runner turns into its own quarantine. A time before the year 1000 is
`Unread::Time`: the two readers differ on the first century and no producer
writes either, so a runner stalls on it.

It has no database client and no runtime of its own.
