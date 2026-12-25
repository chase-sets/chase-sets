# Event store for native API commands

Loads one stream, and appends to it at the version that was read. Rows, ids, locks and refusals are
those of [`event-store.ts`](../event-store.ts), so both runtimes can write the same streams.

`Pool` holds verified connections to one context's database. Every statement is sent unnamed with
its parameter types, so a transaction pooler can sit in between.

What a caller has to know:

1. A lost connection is its own error and not a conflict, because the append may have happened. A
   caller may try again only if its command recognizes its own events.
2. A refusal carries the SQLSTATE and never the server's text, which can quote a value.
3. A gap in a stream's versions fails the read, as `readCompleteStream` does.

Not here, because no native API route needs it yet: event ids chosen by the caller, a time of
occurrence other than now, appends to several streams at once, owner predicates, configuration
grants, request terminals, snapshots, commit wakes and projections applied inside the request.

Two of these are properties of a context, so look for them before its writes move:

1. Commit wakes, if its entry in `infrastructure/platform-runtime/source-context-wake-registry/` is
   active. Without one, consumers find an append on their next poll.
2. Projections applied inside the request, if one of its handler sets has `inlineApply`. Today only
   Checkout's cart has it.
