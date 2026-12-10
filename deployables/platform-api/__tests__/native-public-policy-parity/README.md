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

## Next evidence: separate disposable PG18 run

Only an explicitly admitted fixture may add a real SQL executor behind the pipe. Use three
fresh synthetic owner databases, bound independently by fixed database and login names,
literal ephemeral IPv4 loopback and externally set nonce markers. Verify identities,
PostgreSQL major, actual table resolution, read-only document access and no policy-history
access before starting a request. Connect Hono and the bounded Rust query conduit to the
same respective owner database. Use the actual `platformPolicySchemaSql`; seed as fixture
owner outside the reader process. Keep any reader without writer privileges.

Put active current/future revisions and earlier-update/document-ID tie decoys on each owner,
plus inactive and wrong-key rows that would change the response if selected. Compare both
routes at the first inclusive instant, at the exact switch, and after the final expiry.
Assert actual two-read counts per key, successful owner provenance, current/upcoming order,
same-target fallback and bodyless HEAD; verify removal of every owned disposable resource.
The existing Settlement clearance fixture gives a reference for marker, grant and tie
controls. Neither preflight nor a test pipe proves native TLS or managed database authority.
