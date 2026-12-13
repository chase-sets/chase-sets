# Mounted public policy parity

This fixture compares the current Hono handler and seven TypeScript owner readers with the
Corten handler and the corresponding Rust readers. It does not register a new production
route, choose an owner pool, or connect to PostgreSQL.

1. From a checkout with matching incumbent source and installed dependencies, run
   `node --import tsx /absolute/path/incumbent-fixture.mjs /absolute/path/to/installed-checkout`
   and direct its stdout into a private fixture file. The optional checkout argument is only
   for an installed checkout with a verified matching owner and HTTP source closure.
2. Build the fixture crate on the exact source with the tracked lockfile. Run its executable
   with that fixture on stdin to check in-process owner selection, decoding, and the wire.
3. Run `node pipe-preflight.mjs /absolute/path/to/public-policy-mounted-parity <binary-sha256> /absolute/path/to/oracle.json <oracle-sha256>`.
   This starts the same executable with `--pipe`, an empty environment and a deadline. The parent
   checks the complete statement digest, exactly one whitelisted key, its exact owner, and a
   per-request read ceiling before it returns the corresponding synthetic row batch. The Rust
   owner readers still perform their normal decoding and effective-window resolution.

The preflight includes HTTP success, public validation and sanitized internal errors on GET
and bodyless HEAD. Successful replies require two reads on all seven keys. Wrong owners,
edited SQL, malformed arity, non-string and unknown keys must refuse before a row is read.
Corten adds `private, no-cache` on errors where incumbent Hono omits the header.

## Separate opt-in disposable PG18 proof

The seed control runs without connection settings:

```sh
node --test disposable-postgres.test.mjs
node --import tsx /absolute/path/pg-parity.mjs --preflight <installed-checkout> <oracle.json> <oracle-sha256>
```

Only in an explicitly admitted, fresh synthetic PG18 cluster, use one ephemeral port
published on literal IPv4 loopback and three databases named `public_policy_parity_<owner>`
for `commercial`, `settlement`, and `operations`. Create them under the synthetic login
`public_policy_fixture_owner`. Mark each from the bootstrap session with the comment
`public-policy-parity:<owner>:<nonce>`, using a fresh independent 64-hex nonce per database.
Render one seed plan for each owner, with the exact oracle and installed source:

```sh
node --import tsx /absolute/path/pg-parity.mjs --seed-plan <owner> <installed-checkout> <oracle.json> <oracle-sha256>
```

This prints SQL, not credentials. Independently apply each plan on that database **as the
fixture owner**, passing the external nonce as the psql variable `fixture_nonce`. The plan
checks owner, database, major, nonce and absent policy tables before creating the canonical
schema and loading the synthetic revisions. It creates no logins or grants.

In this disposable cluster only, remove PUBLIC CONNECT/TEMPORARY on the three fixture
databases. Give each `public_policy_<owner>_reader` login CONNECT and SELECT on its own
database and document table, no memberships, no database/schema creation or temp privilege,
no history privileges, and default read-only transactions in that database. Give each
an independent synthetic 64-hex password, distinct from all nonces. Supply
`PUBLIC_POLICY_PARITY_<OWNER>_URL` and `PUBLIC_POLICY_PARITY_<OWNER>_NONCE` for each
uppercase owner label. URLs must be exactly
`postgresql://public_policy_<owner>_reader:<password>@127.0.0.1:<port>/public_policy_parity_<owner>`.
No ambient PG configuration, default port, URL extras, or real credentials.

```sh
node --import tsx /absolute/path/pg-parity.mjs --db <absolute-binary> <binary-sha256> <installed-checkout> <oracle.json> <oracle-sha256>
```

The executable receives no credentials. The parent requires exact reader and owner
identities, marker and relation, privileges and the complete seeded table before running the
routes. Active rows include update and ID ties; inactive/wrong-key rows are poison controls.
The actual Hono and Rust statements must return ordered rows on the same respective owner
database, exactly two reads per policy per request. GET checks the first inclusive instant,
exact switch and final expiry against expected values and windows; HEAD must be bodyless.
Clean up the entire owned disposable cluster after a terminal result. This proof provides
no native TLS, managed authority, production route, staging or cutover evidence.
