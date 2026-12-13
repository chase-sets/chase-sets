# Settlement clearance-window parity

`incumbent-fixture.mjs` emits the established synthetic decoder and resolver cases for the
`incumbent_parity` example. `pg-parity.mjs` uses that same example in pipe mode, admits only
the reviewed Rust SQL and the fixed clearance policy key, and gives back the actual query
rows. Its `--preflight` mode checks the pipe and denial controls without opening a database.

Run the Node script with the pinned Node/tsx from an installed checkout whose owner, policy
infrastructure, and dependency sources match the tested revision:

```sh
node --import tsx /absolute/path/pg-parity.mjs --preflight /absolute/path/incumbent_parity <binary-sha256> <installed-checkout>
```

The separate opt-in `--db` mode is for an explicitly authorized bare disposable PG18
fixture only. It does not create a database, install the schema, seed, grant, or mutate.
Prepare a fresh `settlement_clearance_parity` database on an ephemeral IPv4 loopback port
above 5432. As the fixture owner, set its comment to `settlement-clearance-parity:<nonce>`
with an independent fresh 64-hex nonce; install the exact `platformPolicySchemaSql` from
`infrastructure/platform-policy/schema.ts`; and run `parity-fixture.sql` as that owner
with `fixture_nonce` bound to the external marker. Grant the synthetic
`clearance_parity_reader` login only the access it needs to connect and SELECT
`public.platform_policy_documents`. Give it no ownership, writer privileges, reader
group memberships, or access to policy history. Use an independently generated 64-hex
synthetic password. Supply only that reader's literal loopback URI and marker via
`SETTLEMENT_CLEARANCE_PARITY_URL` and `SETTLEMENT_CLEARANCE_PARITY_NONCE`. Pass `--db`
instead of `--preflight`; keep the binary and source binding unchanged.

Success requires three full incumbent/Rust comparisons: current plus upcoming, the
half-open boundary, and fallback after expiry. The fixture includes visible decoys
for status, policy key, update order, and document-ID tie order. This exercises a
test-only SQL conduit with the restricted fixture reader, not a standalone Rust
connector, managed credentials/isolation, or a deployed Corten route.
