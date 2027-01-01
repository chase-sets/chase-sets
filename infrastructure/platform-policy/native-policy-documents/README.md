# Policy documents in the native API

How staff read, make and change a policy document, for the contexts of the
[native platform API](../../../deployables/platform-api/native/README.md) that keep such documents.
It writes the same events as `createPolicyDocument` and `revisePolicyDocument` in `runtime.ts`, and reads
what `resolvePolicy` and `getPolicyDocument` do.

A context brings:

1. A `Definition`: its own name, the key of the policy, and what its values look like.
2. The value, already checked by the crate that reads that policy.
3. The words for a window of time that is none (`body::Words`).

`change` does the rest:

1. No two documents in force may be of one policy at one time. The table is asked, and not a stream, as in the
   TypeScript. It can be behind, so a document is put in force, or changed while it is, only while every other one
   the table shows is still at the version it shows, in force or not. The id of a new document comes from the key and
   from a count that the history of the policy gives: of the revisions in force for one that is made in force, and of
   the documents made out of force for one that is made so. Whatever puts a document in force, or changes it while it
   is, holds the next id of both kinds free, so it is not stored beside a new one. Where the document is ahead of what
   the table shows, it holds one more of each for each version. Two that are made in force at once are one document,
   and the second is refused. Two that are made out of force are both stored, the second under the id after.
   A document that is not in force is put in force only once the table shows it.
2. A document is changed by the route of its own policy only. Any other id is refused like one that does not
   exist.
3. The event is stored after the version that was read. When another writer was first, the change is refused.
   One that ends a document, or leaves it out of force, looks at its own stream only.
4. The next read is told which event to wait for, under the `source` of the context's `Definition`. It has to be
   the one the context's TypeScript names, which is `platform-policy` where that names none.

`replace` puts a document in force, or makes one out of force, instead of the one that is: the old one ends where
the new one begins, or before that if it does already, and another document of the policy, such as the draft the
new one was made of, may be changed with them. It is one append under the rules of 1, and the new one has to begin
after the old one did. `stated` tells what a document says by its own events, for a step that depends on what it was before.

`set` is `change` for a route that takes the status and the times as they are given, with the words of
`platform-policy` for a time that is none.

`governed::set` is for an operator who sets any policy at the policy console, which knows no policy itself. A context
lists its policies for that as `Governed`: the key, the `source` of a read after a change, and what judges a value. A
policy that is a `reads::Policy` is judged by `governed::decoded`.

`reads` is for a policy that says itself (`reads::Policy`) what it is, what it was at launch and what a stored
value means. `current` tells what holds now, with the document that says so and its history, `document` tells one
document as it is stored, and `in_force` gives a context only the value.

`Document`, `Maker`, `history` and `overlap` are open to a context that stores something besides, as Commercial
Terms does with its schedules and agreements.

`consent::version` tells which version of a consent text is in force, by the events of its activation authority
and never by a policy document. A history that no command writes is a failure (500). It needs `SELECT` on
`event_store_events` only. `consent::Authority` is the whole of what those events say, and has the event that takes the
version in force out of it. Whoever stores that asks who may, and names the version they read.

`Maker::put_in_force` (`consent/putting.rs`) puts a version in force that a policy document approves, if its number is
higher than that of the one in force. The context asks who may and whether the text was published, and says which
version a document's value names. The text is registered first, by itself. A refusal is a code of the TypeScript's.

`body` reads a request as JavaScript does. One that is no JSON fails (500), and so does one with half of a
surrogate pair. `instant` reads the forms of a time that `isIsoInstant` takes and PostgreSQL reads the same way.

Its login needs what the README of each context lists: `SELECT` on `platform_policy_documents` and
`platform_policy_document_history`, `SELECT` and `INSERT` on `event_store_events`, `SELECT`, `INSERT` and `UPDATE` on
`event_store_streams`, and `USAGE` on `event_store_events_global_position_seq`.
