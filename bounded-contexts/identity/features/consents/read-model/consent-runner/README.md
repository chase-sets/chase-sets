# Identity consent projection runners

The opt-in `native-postgres` feature runs one leased pass of either
`identity-consent-projection` (table `identity_consents`) or
`identity-consent-current-state-projection` (the unlogged
`identity_consent_current_states`), chosen by `Group`. Both have source and
target Identity, subscription `identity.<projection>` version 1, revision 1,
checkpoint `<projection>:identity:v1`, lease
`projection-group:identity.<projection>` and streams under `identity.`. The
crate also runs each group's leased truncating reset-and-replay recovery and
the operator's blocked-stream retry. Their settings are checked against
Identity's worker-graph contract, `context.json` and the consent runtime's
handler sets, and their statements against the incumbent's text. This crate
has no worker selection, grant, readiness, wake or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each fact becomes the one statement of the incumbent
`buildConsentProjectionHandlers` or
`buildConsentCurrentStateProjectionHandlers` with the values node-postgres
would bind, sent as text.

- A recording is normalized as `normalizeConsentProjectionFact` does: the
  consent, user and account ids, policy key and version are strings with
  something other than JavaScript whitespace, kept untrimmed, and anything
  else is absent. The subject type is `user` or `account` as given,
  otherwise inferred from the user id and then the account id; the subject id
  is the matching id. A missing consent id, subject type or subject id is the
  handler's throw, which quarantines the stream. The policy key and version
  default to `legacy-consent` and `legacy`.
- The time is the payload's `recordedAt` or `withdrawnAt`, then the fact's
  recorded time, then its occurred time, then the legacy epoch; the updated
  time is the fact's recorded time.
- The consent group inserts the consent as recorded and, on withdrawal,
  updates the consent named by `consentId` alone. A consent that is recorded
  again keeps whether and when it was withdrawn, and recording it never takes
  its updated time back.
- The current-state group upserts the subject and policy's row from a
  recording at the fact's global position or later, and a withdrawal updates
  it only while it still holds that consent at an earlier or equal position.
  Its withdrawal normalizes the whole fact, so one naming only its consent
  quarantines the stream here while the consent group applies it.

PostgreSQL's rejections (a time it cannot parse) quarantine the stream on both
sides. The plan is `plan` in `src/lib.rs`; the write runs in
`src/postgres.rs`. The reset is each group's `truncate-owned-tables`
through the shared runner's `truncate_owned_tables`; a foreign key into the
table from outside the group refuses it.

## Differences from the incumbent

None observed. Every member is normalized to a string or absent before it is
bound, so no array or object reaches a placeholder. A payload that is not an
object is refused by the shared page read, as the incumbent's page read
refuses it, and stalls the group on both sides.

## Evidence and cutover

`consent-native-runner-parity.db.test.ts` runs the example binary for each
group against the incumbent on separate schemas of one disposable database
over the same stored facts. It compares each table, checkpoint, ledger and
quarantine through user and account subjects, inferred subjects, legacy
defaults, blank and padded members, a newer consent for one subject and
policy, a stale withdrawal, withdrawal and re-recording, an unknown consent,
handback in both directions, truncate and replay, operator rebuild, a
foreign-key dependent, the handlers' throws, PostgreSQL rejections and
retries, and a replay that stalls on blocked streams. Account management reads
the current state through its projection predicate fence, so wiring must keep
that predicate on the group's checkpoint. The cutover needs the runbook's
readiness fingerprint and handback rehearsal like any other group.
