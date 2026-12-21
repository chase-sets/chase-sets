# Marketplace buyer offer policy projection runner

The opt-in `native-postgres` feature runs one leased pass of
`marketplace-offer-policy-projection` (source and target Marketplace,
subscription `marketplace.marketplace-offer-policy-projection` version 1,
revision 2, checkpoint `marketplace-offer-policy-projection:marketplace:v1`,
streams under `marketplace.`), its leased truncating reset-and-replay recovery
and the operator's blocked-stream retry. Its settings are checked against
Marketplace's worker-graph contract, `context.json` and the policy runtime's
handler set, and its statements against the incumbent's text. The host serves
it as the `offer-policy` group, off unless the worker lists it.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each fact becomes the one statement of the incumbent
`buildBuyerOfferPolicyProjectionHandlers`, with the values node-postgres
would bind, sent as text, and the fact's stream version for the
`last_stream_version` guard.

- The six `marketplace.offer-policy.*` facts are decoded first, as the
  incumbent's `buyerOfferPolicyCodec` does with zod. `src/schema.rs` is that
  decode: strict objects, the identity, hash, currency and canonical money
  amount patterns, safe integers, string lengths in code points (as zod 4.6 counts them), array
  bounds, the outcome union and zod 4's `iso.datetime()` (leap years, seconds
  required, `Z` only). A payload zod refuses makes the handler throw, which
  quarantines the stream on both sides. A unit test pins the codec, the
  contracts, the canonical money check and the locked zod version, so a change
  to any of them fails until the port is revisited.
- `created` inserts the policy page with the incumbent's initial state, its
  policy and buyer, unless the policy exists.
- `previewed`, `authorized`, `paused`, `stopped` and the retired
  `commitment-consumed` merge their patch into the stored state (`||`) when
  the fact's stream version is later than the row's. The preview's terms are
  zod's output: the retired `itemCommitmentAllowance` dropped,
  `adjustmentBps` defaulted to 0 only when absent, each integer spelled as
  JavaScript writes it. The policy is the payload's `policyId`, not the
  stream's.
- `marketplace.offer.buyer-policy-bound` is read without the codec and inserts
  the Offer's membership unless one exists.

The state and patch are bound as JSON text into jsonb placeholders, so member
order does not reach the row. PostgreSQL's rejections (a membership with no
policy, a stream version beyond the integer column) quarantine on both sides.
The plan is `plan` in `src/lib.rs`; the write runs in `src/postgres.rs`.

The reset is the group's `truncate-owned-tables` over both tables, through
the shared runner's `truncate_owned_tables`; a foreign key into either from
outside the group refuses it.

## Differences from the incumbent

- A payload that is not an object, or a membership member that is an array
  or object, stalls the group without writing rather than being applied. The
  incumbent's page read refuses the first itself. It applies the others (an
  array as a PostgreSQL array literal, an object as `JSON.stringify` in its
  jsonb key order), which this port does not reproduce, so the group needs a
  handback to pass them.
- A stored number beyond the double range (`1e400`), for example inside
  evaluation or outcome evidence, becomes `Infinity` for the incumbent, whose
  `z.json()` refuses it and quarantines the stream. Here the fact does not
  parse, so the page is refused and the group stalls. A census should look
  for such numbers too.

## Evidence and cutover

`offer-policy-native-runner-parity.db.test.ts` runs the example binary
against the incumbent on separate schemas of one disposable database over the
same stored facts. It compares both tables, the checkpoint, the ledger and
quarantine through every policy transition, the decoded terms, the version
guard, repeated creations and memberships, handback in both directions,
truncate and replay, operator rebuild, a foreign-key dependent, codec
refusals and boundary payloads decided by the incumbent's own zod (previewed,
authorized and the retired commitment-consumed facts),
PostgreSQL rejections and retries, and the stalls. Before wiring, census the
stored policy and membership facts for the stalling shapes above, including
out-of-range numbers: one such
fact stalls the group until a handback. The cutover needs the runbook's
readiness fingerprint and handback rehearsal like any other group.