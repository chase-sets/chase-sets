# Discovery suggestion reader view rollout

This is the ordering contract for a future host-managed rollout. The application
does not install or grant access to this view during startup or rebuild.

1. Deploy the rebuild writer that can rebind `public.discovery_suggestion_items`.
   With the view absent, the writer still swaps the two projection tables and
   leaves the view absent. Verify that all processes that can rebuild Discovery
   use the compatible writer before installing the view.
2. Install as the Discovery owner in a transaction using
   `installDiscoverySuggestionReaderView`. An operator-driven install must use
   the same transaction advisory lock with the key
   `discovery-suggestion-reader-view-lifecycle` **before** creating the view.
   The lock serializes the absent-to-present transition with rebuild. A raw
   `CREATE VIEW` outside this protocol is not safe.
   Verify the created view is owned by the Discovery writer and that schema
   access, default ACLs and inherited grants do not expose either table
   generation or grant the view to unintended roles. The helper sets no ACL.
3. Verify a replacement rebuild under the deployed writer before using the
   view for traffic. The view's identity and reader ACL must survive, the view
   must follow the newly active table, and the reader must not have direct
   access to either generation. Verify rollback of an interrupted rebuild
   keeps the old tables and view binding together. Check a fresh login and
   a login held open from before the rebuild to cover both connection lifetimes.
   During shadow population a restricted reader must still see the old view;
   during final publication it must wait rather than see uncommitted data.
4. For runtime rollback, first return traffic to the existing TypeScript API.
   Prefer a release that still has the compatible writer. Before rolling back
   to a release without it, detach the restricted consumer and remove the
   view under the same lifecycle lock. An older writer otherwise can leave
   the view on the retired table and fail on the next rebuild.

Read-only access should be to the security-barrier view, not the base or
shadow tables. It exposes item details only for active rows. It also exposes
distinct bare set codes, including codes found only on non-active items,
because the incumbent synonym lookup uses that membership. Verify the
deployed view's search plan and latency before enabling traffic; filtering
through a security-barrier view can change index use. No production login,
grant, ingress change or rollback is authorized by this runbook. The hosted
fixture uses a generated login and disposable database.

### Separate public item-page views

The unwired item-page reader uses five owner-controlled security-barrier views.
They expose pages (including non-active pages as on the public route), resolved
item aliases, eligible listings with visible quantity and seller display fields,
submitted eligible offers with buyer display fields, and content lines in either
direction. The login can enumerate eligible rows, not just the HTTP window, but
cannot read raw inventory, standalone accounts, buyer standing or redirect history.

Unlike the suggestions index, no production path swaps these seven base
relations; in-place writes, replay and truncation require no view rebind.
Installation and grants are separate host-owned operations behind
[#12317 Choose an enforceable staging isolation boundary for the Discovery suggestion reader](https://github.com/chase-sets/chase-sets/issues/12317).
Install with `installItemPageReaderViews` in the owner's transaction. Verify
ownership and effective privileges: schema USAGE and SELECT only on these five
views, no base-table or column access, writes or schema CREATE. No bootstrap,
deployment or route installs the views or changes the incumbent reader.

### Separate similar-items view

The unwired similar-items reader can enumerate all active search rows, not just the
eight neighbors returned by HTTP. In addition to the seven item display fields,
the view exposes category names and slugs for filtering and the same-category
bonus, and the halfvec embedding for ranking. Status filters rows inside the
view and is not exposed. A privacy owner must approve that access before any
grant. Only the disposable fixture installs the view. Unlike the item-page
tables, the search table swaps generations: an owner-controlled rebind across
rebuild and rollback must be proven before installation outside the fixture.

### Compatible writer receipt

[Platform Deploy 46250443913](https://github.com/chase-sets/chase-sets/actions/runs/46250443913)
passed staging and production for `3a338b32687a8c9cd1c999ceaaaaa07d89582579`.
The staging job logged successful rollouts of both platform API and worker.
That release contains the compatible writer from
[#12202 Keep the restricted Discovery suggestion reader working across rebuilds](https://github.com/chase-sets/chase-sets/pull/12202)
with no intervening changes to the Discovery read model or native connector.
This is deployment evidence for the normal workloads, not evidence that the
views or grants exist or that a rebuild has run in staging. Before installing
either view, the host must recheck the then-active writer revision and any
separately dispatched rebuild job or operator runner.

### Staging isolation boundary

Decision for
[#12317 Choose an enforceable staging isolation boundary for the Discovery suggestion reader](https://github.com/chase-sets/chase-sets/issues/12317):
keep the reader on the existing managed staging cluster and the authoritative
Discovery database, and enforce its boundary with privileges, not with the
database name it may request. No dedicated host, copy, pool or spend.

This changes the accepted direct-reader contract, so it is stated here rather
than substituted. The managed service admits any login to a sibling database
whose ACL grants PUBLIC CONNECT, and one such sibling is superuser-owned outside
the context prefix, so no grant we control can refuse the session. The
incumbent TypeScript Discovery API, which this reader replaces, already holds
a login with the same admission and with owner rights in Discovery. For
Discovery object privileges and the application route, a reader whose only
privileges are Discovery CONNECT, public schema USAGE and SELECT on the serving
views is narrower than the path it replaces. It is not narrower in total
cluster capability: the residuals below apply to both logins. A dedicated,
operator-run PostgreSQL instance would make the reader stricter than the writer
on the same data while adding a host, backups, a restore owner and a second
recovery contract; it is not worth that cost for this boundary.

The boundary the reader must meet, and the proof that replaces a refused
sibling connection:

1. In Discovery: CONNECT, public schema USAGE and SELECT on the two serving
   views only. No base or shadow table, column, sequence, function, TEMP or
   CREATE privilege, and no role membership, direct or inherited. Membership in
   `pg_read_all_data`, `pg_read_all_stats`, `pg_monitor`,
   `pg_read_server_files`, `pg_execute_server_program` or any other
   predefined role is a refusal. The existing provisioning transaction and view
   installer checks already enforce this. Reader SQL is fully schema-qualified.
2. In every sibling the managed service admits it to, including `postgres` and
   `template1`: nothing beyond what PUBLIC holds. PUBLIC must hold no privilege
   on a relation or sequence outside the system catalogs, no EXECUTE on a
   SECURITY DEFINER function outside `pg_catalog` (extension functions such as
   `dblink` included), no large-object privilege, and no foreign server USAGE
   or PUBLIC user mapping. Admission to a sibling is accepted; reading or
   changing anything in it is not. A sibling the check cannot inspect counts as
   a refusal, not as clean.
3. Transport stays verify-full TLS with SCRAM to the direct endpoint. The
   credential lives only in its dedicated Secret and is attached only to the
   native reader.

Accepted residuals, shared with every context login on the cluster:

1. LISTEN and NOTIFY have no per-channel ACL. Any admitted session can listen
   on any channel of a database it can connect to. Notification payloads on
   this cluster must therefore carry only wake metadata (context, stream
   category, positions, event types and topic names, which can include opaque
   account identifiers), never customer content or credentials. The current
   event-store and realtime outbox wake envelopes meet this; a change that puts
   content in a payload needs its own boundary first.
2. PUBLIC TEMP in siblings lets the session create session-local temporary
   objects. This is a resource exposure, not a data exposure, and the
   schema-qualified reader SQL is not subject to temporary-name shadowing.

The sibling rule needs a session in each sibling, because a Discovery session
cannot read another database's catalog. The provisioner no longer refuses
sibling admission before creating the role; it still refuses an unreadable
sibling ACL or PUBLIC CREATE on an admitted sibling. After COMMIT, and before
it reports `provisioned`, it logs in as the new reader to Discovery, lists the
databases that reader may CONNECT to, and opens one read-only verify-full
session per sibling with the same credential to run the rule above as the
reader (`suggestion-reader-sibling-boundary.ts`). Any refused, unlisted or
unreachable sibling, or more than 32 of them, gives `committed-unverified`
with reason `reader-sibling-privilege-refused`: the role exists without views
and is reconciled read-only, like any other uncertain provisioning outcome.
Sibling sessions exist only while the reader's Discovery session is open. The
session in `template1` is brief, but it can make a concurrent `CREATE
DATABASE` from that template wait or fail, so do not provision while a
context database is being created.

The bounded local proof is
`suggestion-reader-sibling-boundary.db.test.ts` on disposable PostgreSQL 18:
a fresh NOINHERIT login, a sibling with default PUBLIC CONNECT holding a
table, a sequence, a large object, a foreign server and a SECURITY DEFINER
function with PUBLIC EXECUTE revoked, plus a second template database standing
in for `template1` (a test session in the real one would block other tests'
`CREATE DATABASE`) and a session in `postgres`. The reader's sibling session
opens, but every read, write, sequence use, large-object read, schema
`CREATE` and the revoked function fail. The check refuses while each of these
exists and passes after it is removed: a PUBLIC-executable SECURITY DEFINER
function, restored PUBLIC EXECUTE, a PUBLIC user mapping, foreign server or
wrapper USAGE, a table, column or sequence grant, schema or database
`CREATE`, a large-object grant, `lo_compat_privileges`, and a
predefined-role membership. TEMP creation and LISTEN on a sibling channel are
recorded as observed residuals, not failures. The provisioner's ordering and
fail-closed outcomes are covered by its unit tests. No staging resource or
grant changes for the proof.

Revoking PUBLIC CONNECT across the staging context databases would narrow every
context login, not only this one. That is a separate platform change with its
own preservation evidence, not a precondition for this reader.

### Measure the staging reader ACL baseline

Before any role change, the Platform host dispatches
`Read staging Discovery suggestion reader ACLs` from protected `main`, using
`read staging Discovery reader ACLs` and the independently approved staging
Postgres primary UUID. The run binds that UUID, the direct endpoint and the
Discovery owner/database to one `landing/staging.tfstate` snapshot. Only the
existing Discovery owner connects, using verify-full TLS and the managed CA;
no admin credential, Kubernetes context, or SQL mutation is involved.

Record the exact run and attempt and its sanitized job summary. On refusal the
failed step log also shows the outcome and fixed reason codes, without query
or connection details. No summary or `unknown` means no usable baseline.
The compact `Discovery staging reader ACL receipt` log is diagnostic only:
it does not replace the exact protected run and its full sanitized summary.
`blocked` lists the observed conditions;
for `public_database_temporary`, `database_acl_implicit: true` means the grant
comes from PostgreSQL's built-in database ACL, not a stored explicit grant. A
revoke from the reader does not override PUBLIC. Stop on that or any other
forbidden grant; do not edit shared ACLs to clear the preflight.

Only this blocker adds `public_temp_impact`, measured in the same verified
read-only transaction. The failed step log also includes the measured inventory
as JSON after `; public_temp_impact=`. If the inventory is unavailable or invalid,
the suffix is omitted; the blocker still stands. The job summary remains the
baseline receipt. Read the inventory as the impact of removing only this
database's PUBLIC TEMP grant, with all other ACLs unchanged:

- `application_owner_temp` and `wake_listener.temp` report `retained` for
  independent effective TEMP (direct or inherited grant, or superuser bypass),
  `public_only` for effective TEMP that would be lost, and `unknown` where that
  conclusion is not safe, including unaccounted role switching or privileged
  paths. Database ownership by itself is not proof of an ordinary TEMP grant.
- `wake_listener.present` checks the one declared Discovery listener role, not
  a session. Read its `login` flag separately from
  `connect_after_public_temp_removal`: the latter is the database CONNECT
  privilege, not a fresh login or a working listener. An absent role has no
  privilege result.
- `public_temp_grantor` distinguishes only grants from the actual database owner
  (`database_owner`), only grants from others (`other`), or both (`mixed`).
  For an implicit ACL this is PostgreSQL's default attribution, not a recorded
  grant action. The attribution is not grant or revoke authority.
- Each `other_session_roles` and `other_temp_relation_owners` count is distinct
  within its own set and excludes the two individually reported roles. These
  sets can overlap. Of `observed`, `public_only` would lose effective TEMP and
  `unknown` could not be classified. Session roles come from visible
  same-database activity, not roles that could connect. The owner connection
  cannot reliably distinguish other backend types. `session_visibility_limited`
  means at least one other activity row had no visible role. Temp relation
  ownership is current catalog evidence, not proof
  of a live session or how the owner obtained the relation.

Zero observed dependence does not establish that no workload needs TEMP:
the snapshot misses disconnected clients, may see pool identities rather than
their callers, and does not observe effective roles after switching or future
use. If the inventory is `unavailable`, its fixed reason distinguishes a
refused query from an unrecognized catalog result; the measured blocker still
stands. Unconfirmed session cleanup makes the entire result `unknown`, as in
the standard preflight. Use this evidence to scope separately reviewed
investigation, not to authorize a change.

When the reader is absent with a clean target ACL, or PUBLIC TEMP is a
target blocker, the same read-only preflight also reports
`sibling_database_acl` in the job summary. It counts connectable sibling
databases with PUBLIC CONNECT, and how many of those also grant PUBLIC
TEMP or CREATE. The receipt omits database names. PUBLIC grants can apply to
a role despite its narrow grants on Discovery. A positive count is catalog
evidence, not proof that a managed connection would be admitted; `unknown`
is not zero. Reconcile sibling access before creating the login. This
diagnostic neither changes the target verdict nor authorizes changing any
sibling grants.

A clean, absent reader with measured sibling exposure also reports
`sibling_connect_impact` from the same read-only snapshot. It counts exposed
databases directly owned by the bound session, exposed databases with a login
dependent on PUBLIC, distinct database/login pairs dependent on PUBLIC, and
how many of those pairs have an observed connection. A non-PUBLIC CONNECT
grant usable by a login, including an inherited grant, is not counted as a
dependency on PUBLIC. The count excludes superusers and refuses ambiguous
implicit `pg_database_owner` grants. Observed connections are a subset, not a
complete list of clients. Among exposed databases it also counts names
outside the staging-context prefix, how many of those have a superuser owner,
connectable templates, and databases with a PUBLIC CONNECT grant from a
grantor other than the current database owner. The naming prefix does not
establish management ownership, and the counts do not establish authority
to act as any owner or grantor. No database or role names are retained. This is scope
evidence only: prove authority and preserved access separately before changing
any shared ACL, and never use this receipt to advance the provisioning gate.

`clean_absent_reader` means the measured ACLs do not block handing off to a
separately authorized staging role administrator. `compliant_existing_reader`
means the catalog predicate passed, not that the login's provenance or
credential custody was verified; do not reset or replace it. The separate
administrator must revalidate the baseline before acting and prove the exact
reader can make a fresh verify-full login with the required effective privileges
before handing off to the installer. The preflight is a snapshot, not
provisioning approval, a deployed-writer receipt, or a view grant.

### Remove explicit PUBLIC TEMP in staging only

This is a separate database policy operation, not reader provisioning or
installation. The
[protected staging preflight observation](https://github.com/chase-sets/chase-sets/actions/runs/47636402068/job/146040483911)
found explicit database-owner PUBLIC TEMP as the only measured blocker. The
application retained TEMP independently; the dedicated listener retained
CONNECT but had TEMP only via PUBLIC. No other session or temp owner was
observed. None of that identifies disconnected clients, establishes PUBLIC
CONNECT, proves the application login owns the database, or authorizes apply.

After independent source review, publication and separate host authorization,
the **Plan staging Discovery PUBLIC TEMP policy** dispatch can collect a
preservation candidate. Use protected `main`, the confirmation
`plan staging Discovery TEMP preservation` and an independently approved staging
primary UUID. The old revoke-only confirmation is refused. There is no apply
input or alternate branch. The fixed step
checks the native dispatch and exact checkout, reads only
`landing/staging.tfstate`, and requires one current
`digitalocean_database_cluster.postgres[0]` and
`digitalocean_database_db.contexts["discovery"]` on that UUID. It uses the
cluster's direct login fields in memory, with verify-full and the official CA
for that UUID. The Terraform provisioners use the same fields for their own
grants; that does not prove the login is the actual database owner. The SQL
snapshot checks that the original and effective sessions are the same on the
exact database, over TLS on a primary, and compares them to `datdba`. A confirmed
different login produces a refusal, not a retry as a different identity. The
older app-credential diagnostic is not a substitute; none of its authority
files are used by the planner.

The planner always rolls back its read-only transaction. Retain only the
sanitized job receipt. Its `snapshot` binds the exact checkout, state revision,
cluster and CA to the SQL observation, including the preflight ACL facts. Counts
are for eligible identities that would lose TEMP, not sessions, and include
disconnected CONNECT-capable logins, reachable NOLOGIN roles, and temp or object
owners. `publicConnect` reports the PUBLIC ACL independently of the listener's
effective CONNECT. A PUBLIC-only `pg_database_owner` is reported separately as
`implicit-only` when it has no evidence of independent use; a TEMP owner, active
login, explicit membership, or unproved alias is not put in that bucket.
Activity identifies the login, not an effective role selected with SET ROLE.
Any actual owner loss and other login losses are counted separately. The alias
still blocks the exact mutation gate. Null impact or counts mean the effect is
unavailable, not zero. `planned` describes catalog evidence only. Neither it
nor a refusal is an apply receipt, proof of deployed listener scope, or
permission to change grants or provision the reader.

The [first owner-backed staging plan](https://github.com/chase-sets/chase-sets/actions/runs/47647504764/job/146075718430)
refused. The application had independent TEMP; 32 other logins and 11
reachable NOLOGIN roles did not. The listener had a membership edge, but the
receipt did not say which direction it went or whether it allowed inheritance
or SET ROLE. Do not treat a listener fix alone as sufficient, or retry the
revoke-only plan on that receipt.

The disposable [PostgreSQL 18 fixture](../../scripts/fixtures/discovery-temp-preservation.pg18.sql)
demonstrates a different approach: replace PUBLIC TEMP with explicit,
non-grantable TEMP for existing principals that would otherwise lose it, then
introduce the restricted reader. It checks the whole existing role matrix for
unchanged effective TEMP, CONNECT, and CREATE, detects an omitted grant, and
checks exact rollback. The fixture grants no authority to run that plan on
staging. A staging candidate must account for the actual role graph, preserve
existing effective access without changing memberships or granting TEMP to
the reader, and specify how later roles get TEMP if they need it. If those
properties cannot be proved for the actual staging catalog and clients, leave
PUBLIC unchanged.

The new receipt reports anonymous listener membership counts separately for
roles granted to the listener and memberships granting the listener role to
others. Each direction has counts for INHERIT, SET and ADMIN. It also reports
candidate explicit TEMP grant counts for existing login and NOLOGIN roles,
including those not currently connected or reachable. The candidate digest
binds that replacement set to the private snapshot; it is not a grant list
and cannot authorize either transaction. No role names, OIDs, SQL commands,
catalog rows or credentials are emitted.

The **Preserve staging Discovery TEMP grants** workflow is the only dispatch
for the replacement. Use protected `main` and attempt 1, with the current
applied writer SHA/run/attempt and the independently approved staging DOKS and
primary Postgres UUIDs. It shares staging's deployment exclusion, but the host
must also reserve the projection and database administration window and verify
that no other staging client configuration is changing.

Dispatch `dry-run` with `dry-run staging Discovery TEMP preservation` and no
reviewed fingerprint. Inspect its successful receipt and compare it to the
catalog impact evidence. Only with that receipt and the reserved staging
window, dispatch `apply` with
`apply staging Discovery TEMP preservation in reserved window` and the exact
`plan` as `reviewed_plan`. Both modes verify the current writer and ready
API/worker workloads before opening the direct owner connection. Apply also
rechecks both private staging state bindings (DOKS and Postgres), the ready
workloads, and the UID and revision of their mounted CA Secret inside the
rollback boundary, before the last catalog read and COMMIT. Secret values are
not emitted.

The grant set is recomputed from the actual owner session before any write. A
different role graph, ACL or workload scope refuses without changing the database.
The transaction grants only non-grantable TEMP to existing roles that would lose
it, revokes only PUBLIC TEMP, then compares the full catalog and effective
privileges before committing. It neither provisions a reader nor grants TEMP to
roles created later. A failed grant, revoke or readback rolls back. An uncertain
commit or missing success receipt must be reconciled read-only before any
subsequent action. Do not rerun an apply or use either planner as post-apply
proof: both require the original PUBLIC grant and will refuse if it is gone.
If a separately authorized exact catalog comparison is unavailable, stop
before reader provisioning. The valid receipt retains only the
outcome, source SHA, plan and expected-state fingerprints, and anonymous grant
and listener-edge counts.

The workload-bound runner does not expose the revoke-only path below. That
path still has no staging dispatcher. An apply adapter's
`openStagingOwner({ mode, approvedClusterId })` must return the dedicated,
already connected `client` and its verified `target` together:

- Match the independently approved UUID to the unique primary in one private
  `landing/staging.tfstate` snapshot. Bind that primary's direct endpoint and the
  exact `chase_sets_staging_discovery` database resource to that same UUID. Use
  the CA for that primary and full certificate and hostname verification. No
  other cluster, database, pooled connection, role switch or fallback.
- Supply only the actual owner login from separately approved custody. The
  core will check the original and effective SQL identities against
  `pg_database.datdba`, the adapter's expected owner name, the fixed database,
  a primary and a TLS session. SQL cannot authenticate a DigitalOcean cluster
  UUID or client-side hostname verification; the adapter has to bind those
  facts before returning the client.
- Return `environment: "staging"`, `stateKey: "landing/staging.tfstate"`,
  `clusterId`, `database`, `connectionMode: "direct"`,
  `transport: "verified-managed"`, `ownerRole` and a SHA-256 `scopeRevision` of the
  verified deployed workload and configuration evidence. Revalidate that
  evidence for both modes. In particular, account for every holder and use of
  the listener identity: the repository's relay uses LISTEN/UNLISTEN only, but
  a different consumer or startup behavior is not covered by that source.
  Stop if the host cannot prove the current deployment and client scope.
- Exclude concurrent database, role, deployment and client configuration
  changes, including other workflows, provisioning, pool/client configuration,
  out-of-band admin operations and role impersonation, through readback and
  commit. The transaction's advisory lock serializes cooperating policy runs
  only. Catalog queries do not exclude arbitrary admin writes, prove HBA rules,
  or inventory superuser impersonation outside the approved workflows.

In that separately authorized scope, run the core's workload-bound `dry-run`
first. It opens a read-only transaction and fingerprints the
exact database ACL, role inventory and membership graph, relevant role settings,
and bound workload evidence. It includes all CONNECT-capable logins regardless
of sessions, observed sessions and temp owners, roles reachable by SET
membership, the implicit `pg_database_owner` role and database/object owners.
Any other eligible role losing TEMP blocks the operation, including
`pg_database_owner` if it has TEMP only through PUBLIC. An unrelated login with
CONNECT through PUBLIC is not presumed unused because it is disconnected.
Unreachable NOLOGIN roles that own no objects are not consumers. Unknown
visibility, other PUBLIC grants outside the expected owner CONNECT/TEMP shape,
a pre-existing restricted reader, unexpected listener privileges or membership,
and missing independent application TEMP all stop the operation. Do not add grants to make
the check pass. The dry-run must be reviewed alongside the fresh protected
preflight and workload evidence. Unexpected impact is a separate host decision,
not an override.

Only a separately approved apply in the same verified scope may pass the
reviewed `plan` fingerprint as `reviewedPlan`. Apply reads the whole state again
before executing the fixed
`REVOKE TEMPORARY ON DATABASE "chase_sets_staging_discovery" FROM PUBLIC RESTRICT`.
It commits only when readback matches the whole predicted state, including the
application's existing TEMP, the listener's CONNECT and loss of TEMP, and the
effective privileges and complete stored database ACL outside that one edge.
There is no CASCADE or compensating grant. Keep the sanitized `plan` and
`expectedState` receipts with the reviewed evidence. Re-run the released
read-only ACL preflight before handing off to reader provisioning.

If completion is uncertain (including COMMIT, cleanup or missing receipt), do
not replay apply or assume rollback. Obtain a separately authorized,
fresh read-only catalog and privilege readback on the same bound target:
compare the full snapshot against the exact reviewed pre-state and predicted
post-state (the receipt fingerprints the cluster UUID, scope revision and
catalog projection). An unknown or different state stops. A separately
approved rollback is limited to the same actual owner restoring
`GRANT TEMPORARY ON DATABASE "chase_sets_staging_discovery" TO PUBLIC` without a
grant option, only if the exact committed post-state is still present and the
host has proved no restricted reader has been provisioned since apply. Keep
reader provisioning and other changes excluded through rollback. In a
transaction read back the exact original state before committing; stop on any
drift or uncertainty. The policy module supplies no rollback command.

### Provision the staging reader login

Use `Provision the staging Discovery suggestion reader` only after the protected
read-only preflight reports `clean_absent_reader` and zero sibling databases
with PUBLIC CONNECT. The zero-sibling condition is the provisioner's current
refusal; the [staging isolation boundary](#staging-isolation-boundary) replaces it
with a per-sibling privilege check once that change is reviewed and released. Reserve the single staging attempt. The workflow fixes the
immutable Secret name to `discovery-suggestion-reader-0000000000000001`; a
dispatcher cannot select another reservation. From
protected `main`, supply the exact applied writer head, run and attempt, the
approved staging DOKS and Postgres UUIDs, and
`provision staging Discovery suggestion reader once`. Keep the quiet staging
window through completion.

The job rechecks the applied writer, ready API and Worker, the direct staging
owner's verify-full connection and the target and sibling ACLs. It writes one
create-only staging Secret, checks the returned bytes without logging them,
then creates the dedicated PostgreSQL role with only target database CONNECT
and public schema USAGE. The SQL transaction checks effective reader and
unchanged shared privileges before commit, including the view installer's
reader boundary. A fresh read-only verify-full reader connection checks the
named role's identity, selected target privileges and absence of sibling
CONNECT; it does not repeat the full catalog scan. The job neither installs views
nor attaches the Secret to any workload.

Require the exact provisioning job to complete successfully and report
`provisioned` with `secretDisposition: confirmed` before handing off to the
separately governed view installer. Kubeconfig cleanup must finish before
success is reported. Retain the workflow run and the receipt's
Secret name, UID and resource version, never the credential. If Secret creation
was attempted but the result is not `provisioned`, do not run again or use a new
Secret name to retry. Reconcile the reserved Secret's metadata and the exact
role/ACL state read-only; a SQL rollback does not remove a Secret. A sibling
PUBLIC CREATE refusal (`sibling-public-create`) has no provisioning side
effects and is not permission to change sibling ACLs. A committed
`reader-sibling-privilege-refused` leaves the role without views: reconcile
it read-only and do not change sibling grants or provision again. Treat `sibling-acl-unknown`
as missing evidence, not a measured grant. A target PUBLIC CREATE or TEMP grant
reports `target-public-create` or `target-public-temp`, respectively.

### Install both staging views

The manual `Install Discovery suggestion reader views in staging` workflow is
only for the initial install. Use protected `main`, the exact successful staging
writer head, run ID and attempt, and the approved staging DOKS and Postgres
primary UUIDs. It refuses a newer unverified deploy, non-ready API or Worker,
different cluster, existing view, or unexpected effective reader rights.

Reserve a quiet staging window through job scheduling and completion: no active
or pending staging deploy, staging projection operation or out-of-band writer.
The install shares the deploy exclusion; the projection workflow has its own
group. Provision only the dedicated `cs_staging_discovery_suggestion_reader`
login through a separately authorized role owner before the install. This workflow
does not create roles or Secrets, broaden shared privileges, rebuild, or change
routing. Stop if the actual reader cannot meet the privilege checks. Do not change
shared grants to make the check pass.

Confirm `install staging Discovery suggestion views` only after authorization
for this staging write. The runner rechecks its writer and binds the approved
Postgres UUID, Discovery owner and database to one private state snapshot before
requesting the CA. It passes the direct owner URL to the installer in a private
file, not the job environment; it removes the snapshot after export and the
owner file and CA after install. The installer uses pinned TLS and installs both
views and their reader SELECT grants in one transaction under the lifecycle lock. Retain the successful
`discovery-staging-owner-install-<run>-<attempt>` artifact. If commit, cleanup,
or artifact outcome is unclear, stop and obtain a separately authorized catalog
and ACL readback; never replay the install to learn its outcome. An install is
not proof of the restricted credential or of a replacement rebuild.

## Staging service comparison

Only after the host has verified the writer and view lifecycle, use the
isolated Rust service revision with its restricted login. This service also
requires `public.discovery_suggestion_vocabulary_candidates`; the rebuild proof
for the item view does not install or verify that second view in staging.
Before starting the service, have the host separately approve the vocabulary
view's definition, owner and grants. The definition must expose only active
Discovery query vocabulary revisions, including their effective windows and
tie-breaking fields. Verify the scoped login sees no unrelated or draft
policies, has SELECT on the two views but not the backing item or policy
tables (including policy history), and cannot update either view. Check
effective privileges, not only explicit grants. Do not use the platform API's
database URL. Neither view nor any ACL is installed by starting the service.

Give the service a ClusterIP and no ingress. Set `useImageDefaultCommand: true`
with its own image so Kubernetes can start it without a shell. The publisher
is separate from the release matrix and deploy gates. It has no managed
database or deployment authority.

1. After separate publication approval, the host checks staging environment
   protection and chooses a window with no active or pending registry
   mutation, including outside Actions. Joining the shared
   `platform-registry-mutation` group can displace a pending run. Dispatch
   [the Discovery image publisher](../../.github/workflows/discovery-suggestion-image-publish.yml)
   from protected `main` with `publish fixed Discovery rehearsal image`.
   It builds only source `4ee2acf7435017f25ecff3120e7588efe1226b80`
   ([prior hosted image proof](https://github.com/chase-sets/chase-sets/actions/runs/46354737072/job/141636642346))
   for `linux/amd64`.
2. The proof job tests the built image ID against disposable Postgres without a
   registry credential. The staging publish job receives that same image archive,
   verifies its hash and config ID, checks registry writability, and refuses any
   existing tag or incomplete registry read. The writable check is not a lock
   against external writers. Do not rerun blindly after a publication or readback
   failure: the push may have succeeded. Reuse requires a separate review of a
   successful prior receipt for the same source and platform and exact current
   digest. Do not overwrite the tag.
3. Before any separately approved apply, retain the successful publish run and
   its `discovery-publication-*` receipt. Use its digest-qualified `image` and
   record the verified `source`, `platform`, and `configId`.
   The receipt checks the registry bytes against the resolved digest and binds
   that single platform manifest to the tested image config. A local image ID
   or mutable tag is not a release receipt. After an isolated apply, match the
   running pod's platform manifest to the receipt before running loopback checks.

The staging values renderer is not connected to a deployment workflow. Render
and inspect the manifests offline before asking the host to apply them:

```sh
set -o pipefail
node scripts/render-platform-helm-values.mjs --discovery-suggestion-staging \
  --image '<Discovery image digest reference>' --managed-postgres-ca-sha256 '<staging CA digest>' \
  --reader-secret-name "$reader_secret_name" | \
  helm template discovery-suggestion-proof infrastructure/helm/platform \
    --namespace chase-sets-platform --values -
```

This prints manifests and neither connects to a cluster nor writes values files.
Do not layer these values into
the normal staging release or add the proof to its atomic wait. The chart
refuses these values under a different release name, and the separate render
must contain exactly the Deployment and ClusterIP Service, with no bootstrap
hook, RBAC, ingress, or other workload. The staging cluster must be verified
before the host deploys the proof.

No ingress means the render adds no public route. A separate Helm release
and ClusterIP are not a network isolation boundary. The host needs to verify
applicable staging network policies or mesh behavior and the existing paths
from the proof pod to the managed database over TLS and to the collector on
port 4318. If those paths are not available under existing policy, stop for
separate approval rather than opening network access during the rehearsal.

The renderer requires an exact Discovery image digest from the platform
registry, the current staging managed-Postgres CA digest, and
`reader_secret_name` set to the approved immutable Secret for this credential
revision. The name is `discovery-suggestion-reader-` followed by 16 lowercase
hex digits chosen for that revision, not a stable alias or a hash of the
credential. It uses the existing platform image pull secret. The only
application Secret reference is the `DISCOVERY_SUGGESTION_DATABASE_URL` key
in that dedicated Secret. The host must provision it separately for the
restricted login. Use a DNS
host and the connector's required options `sslmode=verify-full`,
`uselibpqcompat=true` and
`sslrootcert=/var/run/secrets/chase-sets/managed-postgres/ca.crt`.
The pod mounts just the CA file from the platform runtime Secret and does not
mount a Kubernetes identity token. Its probes use `/health/ready` and
`/health/live`, respectively. Once integrated, the approved staging rollout
must prove the exact candidate image and signals from the existing collector.

Before the isolated apply, record a staging credential readback separately
from the manifest render:

1. Use the explicitly verified staging context and approved Secret name to
   read the metadata. Require `immutable: true` and the expected nonempty
   key. Keep the resulting name, UID and resource version as
   `approved_reader_secret_metadata` for the comparison. The template checks
   that a data map exists before indexing it and requires all three metadata
   fields to be nonempty. It emits nothing if any requirement fails and never
   prints Secret data:

   ```sh
   read_reader_secret_metadata() {
     kubectl --context "$verified_staging_context" --namespace chase-sets-platform \
       get secret "$reader_secret_name" \
       -o go-template='{{if and .immutable .data (index .data "DISCOVERY_SUGGESTION_DATABASE_URL") .metadata .metadata.name .metadata.uid .metadata.resourceVersion}}{{.metadata.name}} {{.metadata.uid}} {{.metadata.resourceVersion}}{{end}}'
   }
   approved_reader_secret_metadata="$(read_reader_secret_metadata)" || exit 1
   test -n "$approved_reader_secret_metadata" || exit 1
   ```
2. Using that exact credential revision and the candidate's approved CA, have
   the host verify a native TLS login and confirm `current_user`,
   `session_user` and `current_database()` match the planned restricted role
   and staging database. Readiness alone does not prove which login was used.
   Do not print the connection string or copy the Secret into a receipt.
3. For that role, verify effective `SELECT` on the two serving views and no
   write privilege, including column grants. Check both table generations
   and the policy backing and history tables for denied reads. Check inherited
   grants and roles reachable through `SET ROLE`; denial in an updatable or
   non-updatable view is not a substitute for checking its ACL. Keep actual
   rejected write attempts in the disposable proof, not in staging.
4. Tie the receipt to the candidate image digest and the Secret revision
   used for rollout. A credential change requires a new immutable Secret
   name, verification of that revision, and a new proof pod. Do not replace
   the Secret under the same name or reuse the old comparison.

The disposable verification and the Helm render do not satisfy this
readback. If it is missing or does not match, do not apply the proof release
or switch callers.

### Set-code plan evidence

Using the separately approved staging reader connection, inspect the exact
`NATIVE_SERVED_SET_CODES` statement from the reviewed
`suggestion-backend/src/lib.rs` with `EXPLAIN (FORMAT JSON)`, binding the same
`text[]` argument the connector sends. Capture the plan for a known bare code
from the planned set-code smoke and for an absent code. This shows the
planner's choice, not which branches executed. Do not substitute the
incumbent's query against the base table, use the owner connection, run
`EXPLAIN ANALYZE`, or change planner settings to force the expected plan.

Check that the lateral existence probe has a `set_code` index condition on
the active generation, not an unbounded scan to deduplicate the security
barrier view. The shadow table copies indexes, but their names can differ
after the swap. Identify the index by its relation and leading key, and
repeat the check after the approved rebuild. Retain the plan shape, relation
and index identity, and whether the condition was present; do not paste
connection strings, raw query values or catalog output into the receipt.
If the default plan is not acceptable, stop before switching traffic rather
than relying on a matching HTTP result or one fast sample.

After the separately approved apply, read back the pod using the verified
staging context explicitly. Set `published_image` to the immutable staging
image reference used in the render and `platform_manifest_digest` to the
published manifest digest for the pod's architecture, not the image config
digest or an enclosing index. Set `managed_postgres_ca_sha256` to the approved
CA digest passed to the values renderer. Use the one returned pod for the
candidate port forward. A pod replacement or container restart invalidates
the comparison; repeat on the current container.

```sh
set -o pipefail
read_candidate_pod() {
  current_reader_secret_metadata="$(read_reader_secret_metadata)" || return 1
  test -n "$current_reader_secret_metadata" || return 1
  test "$current_reader_secret_metadata" = "$approved_reader_secret_metadata" || return 1
  kubectl --context "$verified_staging_context" --namespace chase-sets-platform get pods \
    --selector 'app.kubernetes.io/instance=discovery-suggestion-proof,app.kubernetes.io/component=discovery-suggestion-corten' \
    -o json | node scripts/discovery-suggestion-rehearsal-pod.mjs \
      --image "$published_image" --platform-manifest-digest "$platform_manifest_digest" \
      --ca-sha256 "$managed_postgres_ca_sha256" --reader-secret-name "$reader_secret_name"
}
candidate_before="$(read_candidate_pod)" || exit 1
candidate_pod="$(printf '%s\n' "$candidate_before" | jq -er .podName)" || exit 1
```

This readback refuses more than one selected pod, including an old pod still
terminating, or a pod whose exact reader Secret name/key differs from the
approval. It prints only pod and container identity, the image ID, the restart
count and the reference name/key. The metadata check separately refuses a
missing, mutable or replaced Secret. The annotation proves the checksum declared by the pod template,
not the mounted CA bytes or a TLS login against them. It does not verify the
collector or the suggestion contract.

With the existing staging `pods/portforward` permission, forward directly
to the approved incumbent API pod and the candidate pod from the readback.
Bind explicitly to `127.0.0.1`, using local port 18080 for the incumbent and
18081 for the candidate (pod port 8080). Do not forward the candidate Service
instead: that would not bind the comparison to the verified pod. A successful
forward proves neither Postgres reachability nor collector delivery.

Use stable staging search words with at least two default suggestions,
including the expected slug.
Also choose a different query with a real alphabetic set code and collector
number, such as `SET 4/102`, with a known result. That shape exercises the
set-code membership query, not only text ranking. Verify index use with the
separate plan check:

```sh
node scripts/discovery-suggestion-cutover-smoke.mjs \
  --incumbent http://127.0.0.1:18080 --candidate http://127.0.0.1:18081 \
  --query '<known catalog words>' --expected-slug '<expected slug>' \
  --set-code-query '<set code and collector number>' --set-code-expected-slug '<expected set-code slug>' || exit 1
```

Read back the same candidate after the comparison. Accept the smoke result only
if the full receipt is unchanged, including the container ID and restart count:

```sh
candidate_after="$(read_candidate_pod)" || exit 1
test "$candidate_before" = "$candidate_after" || {
  printf '%s\n' 'Discovery rehearsal container changed; discard the comparison.' >&2
  exit 1
}
```

The command uses only GET and HEAD. It refuses non-loopback origins or
redirects, checks both services are the intended sides, compares the full
ordered JSON results of both queries, verifies the one-result and oversized
limits preserve the first result and the default response respectively, and
checks blank and HEAD. Record the oversized case as parity for the chosen
query. To claim the eight-result cap itself, independently establish that
more than eight rows match and record that both sides return exactly eight.
The smoke also verifies that an
earlier encoded name and a later duplicate do not override the first literal
`q` parameter. The neighboring bulk-cart preview must continue to answer only
on the incumbent. The command prints counts or failure labels, not catalog
results or request values.

Use `--trace-receipts` when the host can read the collector output. The
comparison sends a fresh sampled W3C `traceparent` for each suggestion request
and prints only its trace ID, method, fixed probe label, and elapsed
milliseconds after the full comparison passes. Elapsed time includes the
loopback forward and response validation. Keep the incumbent and candidate
samples for both ordinary and set-code GETs, but do not treat one smoke sample
as an index-plan check or a latency SLO. Look up the nonblank Candidate GET
and HEAD by trace ID:
they must have a server span from the isolated Discovery service carrying the
suggestion route and the expected status. An absent span or a span from only
the incumbent is not backend-attributed proof. The trace ID is a lookup key,
not proof by itself.

### Ending the isolated comparison

Capture the image, pod, credential revision and parity receipts before
removing the candidate. Record a failed comparison as failed; removing the
candidate does not clear it. Stop the two local port forwards. The host owns
removal of the isolated `discovery-suggestion-proof` release in the verified
staging context. Read back that its Deployment, pods and ClusterIP Service
are gone and that the normal platform release still serves suggestions and
the neighboring route. No ingress rollback should be necessary because this
comparison does not attach an ingress or select the candidate for callers.

The isolated Helm release does not own the approved revision-specific reader
Secret, the reader role, or the serving views. The host must separately
decide whether to retain the scoped credential for an approved follow-up or
retire it after confirming there are no consumers. Do not drop the views as
part of Helm cleanup. Removing a view is a separate database action that
requires the lifecycle lock and the rollback checks above.

This is pre-switch evidence, not an ingress or canary test. Changing only
public ingress cannot move the Marketplace Corten calls: they use
`ListingCreate::suggest` against the internal platform API. The header calls
it anonymously from `search.rs`. The signed-in picker in `listing_new.rs`
also serves Add Inventory (`inventory_list.rs`) and the import repair drawer
(`imports.rs`). An ingress-only swap would leave these calls on TypeScript.

1. Verify an unauthenticated GET and a bodyless HEAD at the public
   `/api/marketplace/items/suggest` path. A nonblank query with a known
   result must reach the selected backend. Also check that a neighboring
   item or bulk preview still reaches its existing handler.
2. On the anonymous Marketplace header, enter a nonblank query and verify
   the expected suggestion points to its item page. An empty result does
   not prove a successful read: `/search/suggest` intentionally returns
   an empty list if its upstream request fails.
3. As a signed-in seller, search the catalog picker at
   `/account/listings/new` using words, not a catalog item ID. An exact ID
   uses Inventory instead of Discovery. Verify a known item appears using
   the picker's GET search only; do not POST the listing form.
4. Use the same text lookup in Add Inventory at `/account/inventory`.
   Verify the picker shows the expected item and the surrounding inventory
   still loads. Do not submit Add Inventory or record an offline sale.
5. In an existing seller import with an unresolved row, open
   `/account/inventory/imports/{batch}?resolveRowId={row}` and use Find with
   search words. Verify the expected item appears in the drawer and the row
   remains unresolved. Do not upload, apply a fix, or commit the batch. If
   no suitable row exists, record the missing receipt rather than creating
   one as part of this read check.

The remaining TypeScript header, listing, and Inventory components
reference the same API contract in source. That census is not evidence
that those React components are still served. The import check above is
the Corten GET, not the held Catalog UAT or a provider call.

For a separately approved cutover, prefer reversible backend selection in the
existing suggestion handler after the platform API's authentication and
read-consistency middleware. A GET or HEAD with a freshness receipt may match
the existing `/items/:id` declaration before routing to `/items/suggest`;
the API route fixture asserts that neither method reads suggestions on a
stale receipt and that both resume once the projection catches up. Preserve
that behavior instead of sending receipts or caller credentials to the
isolated service. If the selected backend receives an already parsed numeric
limit over HTTP, clamp it before serialization. For example, a decimal
`1000000000000000000000` reaches the incumbent cap of eight, but naively
serializing the parsed JavaScript number as `1e+21` makes the native
decimal-prefix parser read one. Correlate each nonblank check with a
backend-attributed trace or counter; a matching response alone could be
from the TypeScript backend. Keep neighboring routes and
unsupported methods on the incumbent contract; roll back by selecting the
incumbent backend and verifying the same paths.
