# Commercial Terms policy document runner

The opt-in `native-postgres` feature runs one leased pass, one leased recovery
step or an operator's blocked-stream retry of
`commercial-terms.platform-policy-document-projection`, on the shared runner's
`run_fenced`, `recover_fenced` and `retry_fenced`. The group is revision 1,
replay-only and local to Commercial Terms. Its lease is
`projection-group:commercial-terms.platform-policy-document-projection` and its
checkpoint `platform-policy-document-projection:commercial-terms:v1`.

The other contexts' policy groups read `platform-policy.document-` streams alone
and share [one runner](../../../../../infrastructure/platform-policy/native-projection-runner/README.md).
Commercial Terms also keeps a document on each stream of a fee schedule or an
account agreement, and those streams start with events of an older shape. This
crate makes such an event the shared one it stands for
(`legacy-policy-events.ts`), then has the shared crate plan and write the
document and its history row:

- A schedule's document is keyed by its account type, and an agreement's by its
  account id without the white space around it, in lower case and with `-` for
  `_`. The stored value keeps the account id as it was recorded.
- A revision names neither. It takes the account type or account and the key
  from the document as the facts before it left it, read in the same
  transaction.
- Terms created without a shipping allowance get 500 basis points. A revision
  without one stores none.
- A change that names nobody is recorded as its appender's. This holds for the
  shared events too.

The rules are in `src/lib.rs`.

## What quarantines and what stalls

- A revision of a document that is not there, or whose value is null, quarantines
  its stream, and so does one that names no document.
- An agreement for anything but an account id quarantines, as does whatever
  PostgreSQL refuses: a missing status or a text that is no time.
- A payload that is not an object stalls the group before that fact.

## Differences from the incumbent

- An account type, a revision's document id or another member of a text column
  that is stored as something other than text stalls the group. The ledger
  records the fact as transient, nothing is quarantined, and an operator hands
  the group to the incumbent, which applies it. A native replay over history that
  holds such a fact stops at it again.
- A pass does not invalidate any process's policy cache. The incumbent
  invalidates that of the process which applies the projection. What any reader
  holds is bounded by the cache's maximum age.

## Evidence and cutover

`policy-document-native-runner-parity.db.test.ts` runs the example binary against
the module's own handler set on separate schemas of one disposable database. It
compares documents, history without its sequence-assigned `history_id`, the
ledger, the checkpoint, the generations, the quarantine and the row count of
every table through:

- schedules, agreements and shared documents that are created and revised, on
  each of the three kinds of stream, with and without an allowance or an actor,
  and values of every JSON type
- streams with a similar name and events of another type, which are not read
- handback in both directions, another worker's lease and two workers at once
- a lost recovery marker over deleted rows, with and without blocked streams, and
  an operator's rebuild
- a pass killed while it waits to store a revision, and a ledger write that fails
  after the rows and rolls them back
- each of the stalls and quarantines above, a retry that is still blocked, and
  retries that apply a revision whose document has arrived and a corrected
  agreement with the revision deferred behind it

Before cutover, confirm that the group has no blocked stream, and census the
stored events for members of a text column that are not text.

The target role needs these grants, beside those every group needs:

- SELECT, INSERT and UPDATE on `platform_policy_documents` and
  `platform_policy_document_history`
- USAGE on `platform_policy_document_history_history_id_seq`
