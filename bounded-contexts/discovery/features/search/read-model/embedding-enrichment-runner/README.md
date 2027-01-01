# Search embedding job

The opt-in `native-postgres` feature runs the worker's scheduled job
`discovery.search-embedding-enrichment`. One pass takes a batch of active search items
that have no vector for the text they have now, or one of another model, sends their
texts to Voyage in one request and stores the vectors it answers with.

This crate selects nothing. A host runs the job by naming it, and names the Voyage
account with `chase_sets_discovery_voyage::keep` before the first pass. The worker's
native host does both when `WORKER_NATIVE_JOBS` lists the job, which is empty by default.

The worker hands the job over only where it schedules the incumbent: with a Voyage key, and
while `DISCOVERY_SEARCH_EMBEDDINGS` does not switch the enrichment off (`disabled`, `off`,
`false`, `0` or `kill`). Otherwise neither runtime runs it, the worker logs
`native-job-host.not_composed`, and the host is never given the key.

The key and the texts go to the configured address only: a redirect is refused. So is a
reply far larger than the vectors asked for.

## Sharing the table

The search projection, its rebuild and the market refresh write the same rows. Every
write here is a transaction of its own on one row and touches the four embedding columns
only, so it needs none of their locks: it waits for a row they hold, and never holds one
while it wants another. A vector is stored only while the row still has the text it was
made from. The search projection drops a vector when it changes the text, and a rebuild
carries one over by the hash of its text.

No transaction is open while Voyage is asked.

## Differences from the incumbent

- When Voyage asks for a wait longer than the longest backoff, the pass ends, as the
  incumbent's does. It also ends when the wait is longer than the pass has time for. The
  job is due again when Voyage asked for it, after half a minute at least and an hour at
  most. The schedule holds every worker to that; the incumbent holds only the worker that
  was asked.
- After any batch Voyage did not answer, or an item it could not store, the job is due
  again after half a minute. The incumbent's worker waits longer after each failure, up
  to half a minute, and each worker for itself.
- A request is made only when it can end in the first 48 seconds of the pass. If every
  request takes its longest at the default settings, three fit and not four.
- The hash of each changed text is written on its row before Voyage is asked, but no more
  of them once the pass is ten seconds old. The items still without theirs are left for a
  later pass, and the others are asked for. The incumbent writes them all, however long
  that takes.
- An item the database refuses, or whose row is held for more than five seconds, is named
  and the others are stored. If a row is held while its text's hash is written, before
  Voyage is asked, the pass ends and nothing was paid for.
- When another worker takes the lease while Voyage is asked, what it answered is stored
  and nothing more is asked.

A pass counts the items it read, those Voyage answered for and the vectors it stored, and
`totalTokensAmount`. Of a failure it says the model or the item and a short code:
`voyage-unreachable`, `voyage-refused-<status>`, `voyage-unreadable`, `record-refused` or
`record-unavailable`. The key, a text and what Voyage wrote reach none of these.

A pass can take most of its minute when Voyage is slow. Until it ends it holds back the
other native jobs that wait on another service, and no projection.

Once the schedule is due (`DISCOVERY_SEARCH_EMBEDDING_INTERVAL_MS`, one second by default),
the worker asks Discovery whether a text waits before it takes the host. While none does
the schedule stays due, so it asks again at each poll (`WORKER_POLL_INTERVAL_MS`). The
question (`../waiting-embeddings.ts`) reads the ends of two partial indexes. Only a pass
that finds something reads the active items.

## Evidence and cutover

`../embedding-enrichment-native-runner-parity.db.test.ts` runs the job against the
incumbent over two copies of the deployed Discovery schema, with one stand-in for Voyage
on the same machine. It compares every request, every column of the search items, the row
count of every table and the schedule. It covers refused and unusable answers, items that
change while their text is out, a rebuild's swap, a market refresh that holds a row, a
lost lease, a crash, two passes at once, and a handover in both directions.

The host binds Discovery and the control plane. The target role needs:

- SELECT on `discovery_search_items` and `discovery_search_catalog_items`
- UPDATE on `embedded_text_hash`, `search_embedding`, `embedding_model` and
  `embedding_updated_at` of `discovery_search_items`

A rebuild replaces `discovery_search_items`, so a role that does not own the table needs
its grants again after each one.

Before the cutover, confirm that the worker's pods reach Voyage directly, since the host
uses no proxy, and that `VOYAGE_EMBEDDING_TIMEOUT_MS` is 45 seconds or less: the account
is refused otherwise, with the reason `voyage`, and the job stays with the incumbent.
