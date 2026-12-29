# Policy documents in the native API

How staff make and change a policy document, for the contexts of the
[native platform API](../../../deployables/platform-api/native/README.md) that keep such documents.
It writes the same events as `createPolicyDocument` and `revisePolicyDocument` in `runtime.ts`.

A context brings:

1. A `Definition`: its own name, the key of the policy, and what its values look like.
2. The value, already checked by the crate that reads that policy.
3. The words for a window of time that is none (`body::Words`).

`change` does the rest:

1. No two documents in force may be of one policy at one time. The table is asked, and not a stream, as in the
   TypeScript.
2. A document is changed by the route of its own policy only. Any other id is refused like one that does not
   exist.
3. The event is stored after the version that was read. When another writer was first, the change is refused.
4. The next read is told which event to wait for, under `platform-policy`, or under the name of the context where
   its `Maker` is `named`, as the TypeScript does with `commitSourceContextName`.

`Document`, `Maker`, `history` and `overlap` are open to a context that stores something besides, as Commercial
Terms does with its schedules and agreements.

`body` reads a request as JavaScript does. One that is no JSON fails (500), and so does one with half of a
surrogate pair. `instant` reads the forms of a time that `isIsoInstant` takes and PostgreSQL reads the same way.

Its login needs what the README of each context lists: `SELECT` on `platform_policy_documents`, `SELECT` and
`INSERT` on `event_store_events`, `SELECT`, `INSERT` and `UPDATE` on `event_store_streams`, and `USAGE` on
`event_store_events_global_position_seq`.
