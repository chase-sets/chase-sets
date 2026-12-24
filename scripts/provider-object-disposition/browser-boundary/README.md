# Installed Browser Boundary

This is the CI-only boundary slice for #8952. It does not authorize an operator
host, a provider window, a secret, or a capture. `assertBrowserAdmission` refuses
operator callers before launching anything. #8364 owns operator authority.

When a change can affect this boundary, the Static Checks job installs and
observes the candidate on an ephemeral GitHub-hosted `ubuntu-24.04` VM, as its
actual sudo-capable runner principal.
`scripts/lib/provider-browser-boundary-scope.mjs` lists those inputs; an unknown
change list also runs the controls. A green Static Checks job that recorded them
as not run is no evidence for this boundary.
Root and host runner processes are trusted administrators; Chromium and its
descendants are not. The AppArmor profile grants namespace construction, not a
firewall. The installed native launcher owns the network/root/handle boundary.
Setup archives native inputs only from an exact commit byte-identical to the
checkout: the candidate or, for a pull request that never changed them, its
merge ref's base tip contained in `refs/remotes/origin/main`, as
`provider-boundary-native-source:<head|base>:<sha>` records.

## Protocol

When the installed Chromium launch rejects, the `sandboxed-chromium` mediation
record appends a bounded `launch` envelope. It recognizes only whole,
PID-bound Playwright message lines (`<launched>`, `[pid][out]`, `[pid][err]`,
and the exact process-exit line), deduplicates identical lines, and emits only
the closed class, window, exit code/signal vocabulary, and a `nativeRefusal`
stage when the refusal bytes are bound to the same PID and status 78. Unknown,
partial, conflicting, multi-PID, ANSI, and format-drift evidence remains
`unknown`/`null`; no message, stderr, argv, path, or trace text is retained.
The hosted `B3-launch-refusal-class` control runs the installed launcher with
the shared Chromium options and a wrong 64-hex digest, requiring the exact
`exited`/`from-launch`/78/`source-identity` envelope and failing closed on
Playwright format drift.

The launcher stays non-dumpable. Each outer or nested seed closes inherited
descriptors and installs an x86-64-only seccomp allowlist before becoming
dumpable. The protected parent maps, checks namespace type/owner/parent, joins,
rereads the maps, kills and reaps that seed. Readiness, reap and total budgets
are respectively 1000, 250 and 1500 milliseconds. Any refusal kills the active
seed without replacing the first error. There is no self-map or unfiltered
fallback. The private root uses bind-self, pivot and old-root detach.

CP-T is the protected transition. CP-A is the final nested-probe admission.
Both exact lines, status zero and empty stderr are required. CP-B is the real
Chromium observation; neither of the earlier checkpoints proves it. Direct
installer probes have their own 5-second deadline and 1-second kill grace.

The hosted observer distinguishes pathname checks from Chromium's proc-fdinfo
sandbox root. An ESRCH lookup alone is not absence proof: that root must bind
to the owned init's private proc mount, with stable process and image identities.
Capability observations distinguish the launch user namespace (all sets dropped)
from a proved descendant user namespace. Only the sealed-root Chromium sandbox's
scoped CAP_SYS_ADMIN form is accepted there, with no-new-privileges and no
inheritable or ambient capabilities. Host, unrelated and unreadable namespace
ancestry refuse. Observer namespace descriptors are used only for inspection and
closed in the observer; none is transferred to the workload or its launcher.

After the snapshot, a selected record's failed status, label, namespace or final
identity read is omitted only when a stat recheck proves it gone (ENOENT/ESRCH),
zombie or replaced by a different start time. Same-live, image/parent drift and
unknown identities still refuse; malformed status and root failures never omit.
Other records must complete every inspection. Non-root refusals retain their
stage line and append `provider-boundary-observer-detail:<errno>:<identity>`.
Both fields use closed vocabularies; raw exceptions and paths are never emitted.
The diagnostic parser retains stage-only output with unknown detail and rejects
extra, malformed or oversized captures. Root refusal bytes and parsing are
unchanged. Omitting a record neither signals it nor waives required control roots.

SF constrains seed syscalls, not peer-side namespace acquisition. B-H1 remains
an accepted hosted-administrator residual: reaping a seed does not revoke a
trusted peer's namespace descriptor or membership. VM disposal is its outer
bound. Operator-host implications remain with #8364.

## Ownership

The launch creates no persistent named host temporary. Kernel-owned private
mounts hold its temporary profile. Caller observations bind launcher/children
by their own PID, parent PID and start time, not by age or name. The installer
never signals a process. Removal validates target/profile/input paths before
mutation, then requires two complete empty ownership censuses. Live, orphaned,
ambiguous, unreadable, capped or missing-key states refuse without deletion.
If metadata disappears mid-census, only a missing stat, or a terminal stat that
is Z/X or flagged exiting (PF_EXITING) with the same PID, start, parent and
kernel flag, proves that record exited. A permission error proves nothing; it is
accepted only when stat is then missing. A live record keeps its latest parent;
replaced and unexplained records still refuse. This shared census governs native
identity observation, the process-tree observer and per-case installation
removal, without retries or new budgets.

Between two census passes the removal classifier (#10023) identifies a process
by PID and start only; reparenting is not drift. A candidate is a record in a
non-initial PID namespace or with the launcher or target image; UID alone never
makes one, and every possible root or member is a candidate. Start/image drift
and parent-order inversion refuse only when either record is a candidate. An
exact exit is not drift: same PID and start, an image before, then a non-kernel
`Z` record without an image. A zombie member keeps its UID and namespace, so it
still refuses as live or orphan; an exited launcher is no longer a root, but
removal still needs the existing second empty pass. Foreign-image and
member-cycle checks, the same-read exit proof above and every census refusal
are unchanged. `ownership.py` is an installed source, so a predicate change
also changes the installed source digest. The other `snapshot()`/`parse_stat`
consumers do not classify.

Success, failure, cancellation and handled shutdown require event-driven owned
drain. No periodic sweep substitutes for terminal cleanup. Runner loss or an
absent cleanup-complete mark means externally disposed/unknown, not cleaned.
The census-to-deletion admission race remains unknown under the bound protocol;
this implementation does not add a lock descriptor or claim atomic removal.

### Removal Witness

The diagnostic-only I/W exception in #8951 comment 6105251974 adds one
`provider-boundary-removal-witness:` line before an ambiguous installer refusal.
It does not change CP-T/CP-A, native 78, installer/wrapper 1, ownership predicates,
iteration order, deadlines, or deletion authority. Success adds no diagnostic.
The first propagated ambiguity uses the classifier's same-read records, never
a later census: `identity-drift`, `parent-order`, `foreign-image`, or
`member-cycle`. Stable unrelated input is `none`. Candidate start/image drift
still refuses and is not proof of foreign ownership; exact exits and
non-candidate drift or parent order emit no witness. Non-candidate drift stays
valid v1 grammar.

Version 1 is a closed ASCII line, including exactly one trailing LF, at most
1024 bytes. Its fixed field order is `v1;predicate=...;records=...;start-drift=...;
image-drift=...;repeated-pid=...;chain-length=...` (no whitespace or line break
inside the record). There are two pipe-separated records for identity drift
(previous/current) or parent order (child/parent), one otherwise. Each record
is `pid,parent,start,device,inode,namespace,uid,image`. Namespace is
`initial|noninitial`, UID is `admitted|other`, image is
`launcher|target|other|none`; `target` means the existing installation-device
and path predicate, without exposing that path. A `none` image has `-,-` instead
of device/inode. Canonical decimal PID/parent values are bounded by 2147483647
(PID positive); start/device/inode by 18446744073709551615. JavaScript compares
these as BigInt, never rounded Number values. Drift flags are 0/1 and must match
the comparisons. Only a cycle has nonzero repeated PID and chain length
(1..4096 visited members before the repeat); no full chain is emitted.

The helper redacts at selection. The installer validates the complete bounded
helper stdout/stderr capture, including framing, before forwarding a witness.
All exact I/W consumers use `removalRefusal`, which validates the witness and
the entire original envelope together. Missing, duplicate, extra, truncated,
overflow, noncanonical or inconsistent detail cannot pass an ambiguous-output
assertion or authorize deletion. Invalid helper detail becomes census refusal;
resources remain retained. Raw paths, argv, environment and exceptions are not
forwarded. Native and non-ambiguous output contracts remain unchanged. A failed
per-case cleanup line adds `removalStage` (the stage `removalRefusal` accepts,
else `unknown`) and `removalWitness` (the validated line for an ambiguous
refusal, else `null`); the original case error still wins.

Diagnostic evidence must retain the FIRST normal final-head hosted removal
after complete unchanged serial controls, renderer cleanup/reinstall and final
admission, with exact head/run/owning job/step, image/kernel, installed/source
digests, statuses and complete validated output. Success is NONREPRODUCTION,
root UNKNOWN; a valid witness is not automatic causal attribution. Missing or
invalid detail is diagnostic failure. Neither a control aggregate, later proc
scan nor manual repetition substitutes. This diagnostic does not complete
#8952, waive a required red gate, or grant a causal/lifecycle repair.

## Proof Status

Native results come only from the candidate's hosted Static Checks job. Local
protocol/ownership tests are synthetic fixture or source-contract evidence.
They are not native feasibility, full acceptance, or controller-release proof.

The initial hosted probe implements restored CP-T/CP-A, CP-B open/close,
exec/descendant labels, PID/start observations and normal owned drain. The
installer includes governing-only network mutation and admission negatives.
Hosted controls also check exact setup/launch temporary names and attempt removal
with one and two live browsers, comparing both emitters' complete refusal bytes,
their separate statuses, installation identity and functional browser survival.
A root-only synthetic missing-key stimulus checks census refusal alone and with
a live browser, restores the exact header and requires fresh admission. It is
never part of the workload root. Cleanup completion requires
the exact names and loaded profile to be absent.
Dedicated hosted controls now cover transition KILL/TERM/deadline, hostile seed
syscalls, closed native diagnostics, census/path stimuli, PID-reuse attempts,
concurrent survival, peer holdings, interrupted removal and browser lifecycle.
Each reports its own execution result. Cap construction, PID reuse and peer
access can be refused by the runner; their explicit nonconstruction is not PASS.
Ancestor-path mutation is not performed outside the installation footprint.
The source-bound `path-fixtures.py` executes the shipped installer/wrapper with
only their fixed names rebound in an unprivileged owned tree. Actual realpath
resolution, exact refusals, effect sentinels, equality-only bypass and ordering
mutants distinguish this fixture proof from native installed-ancestor proof.
The hosted case repeats it with a live browser and checks identity and newPage.
The native cap stimulus uses 17 guardian/shard pairs, at most 255 leaf pidfds
plus one shard pidfd per guardian. Atomic clone3 PID/pidfd publication into a
shared ledger and shared FD table retains leaf ownership if the shard dies.
The guardian subreaps and retires only those leaves through their pidfds; EOF
cancels construction/lifetime and the unchanged 2000ms drain bounds retirement.
No inherited resource limit or production census bound is raised.
Control 13 records the readiness-bound L/I1/main-Chromium chain, not every
short-lived Chromium startup helper as a permanent identity. The read-only
`identity-controls.py` discovers that exact parent chain and then rereads only
its recorded PIDs before and after refusal, including start, parent and executable
device/inode. Missing, dead, reparented or replaced identities fail; the baseline
is never refreshed to hide loss. Functional `newPage` and installation/refusal
checks remain separate. The full descendant confinement observer and production
ownership census are unchanged. The synthetic identity-loss negatives exercise
each required role; startup-helper churn is a separate discovery fixture.
The full hosted step executes the complete AC-D3 matrix and emits
`installed-boundary controls: PROVEN` only after every control completes. A
green diagnostic subset is still not AC-B1..B5 PASS; exact-head hosted logs,
not this inventory, provide the governing proof.

The 13c orphan helper samples its own generated tree (PID, start and
executable) at readiness and again at EOF, before signalling. It reports closed
states for both final execs (setpriv to shell, shell child to sleep) and whether
the tree changed between those endpoints. An unchanged tree is not foreign
attribution: endpoint samples can miss a transient drift. Retirement failures
name a closed reason with only an allowlisted errno. Hosted reporting separates
construction, refusal, survival, page, retirement, admission, browser drain and
per-case cleanup, so a page-close PASS followed by retirement failure reports
retirement. Readiness waits, within the unchanged one-second budget, for both
final execs below the retained init (same PID and start) and then retains the
sleep leaf through its own pidfd; the admitted UID alone can precede either
exec. A readiness failure still reports its last sample. Retirement holds each
member's pidfd through the unchanged 2000ms poll: only ENOENT/ESRCH on its stat
confirmed by that pidfd is disappearance. Same-live, replacement, any other
read error, malformed stat or an unconfirmed pidfd fails with a closed reason.
Census predicates are unchanged, and a green repair is not a historical cause.

`.github/workflows/browser-boundary-diagnostics.yml` is a manual, nongoverning
repetition: one allowlisted selector (`13c-alone` or `13c-concurrent-live`),
exactly 20 serial iterations with per-case cleanup, every iteration retained and
any unrecovered failure reported as not-run. It ends with a SUBSET / NOT PROVEN
line, never the full step's terminal line, and its check and summary artifact
cannot satisfy a required check, #8952 or delivery-circuit recovery. All green
means no reproduction, not a cause. Static Checks still runs the complete step
whenever a boundary input changes.

## Callers And Ownership

The bound caller census is Packet P in #8951 comment 6031379240. Main did not
contain its historical capture callers. This slice restores their boundary
obligations against the currently shipped `captureEvidenceWindow` interface,
not the held branch's capture implementation. The bare entry point refuses:
there is no default private fixture source, credential reader or provider
factory. A trusted sibling-owned composition must supply those closures.

- Installer and adapter: source binding, CP-T/CP-A parsing and closed diagnostics.
- Capture main: operator admission before private closures, repeated admission
  and reviewed-head checks, claim before opening, then boundary before readers.
- Driver: expiry/cancellation closes the owned browser; memoized disposal uses
  the canonical disposition policy and preserves the first error.
- CLI and PowerShell wrapper: closed recursive validation before publication.
  The publisher binds the manifest digest, validates serialized bytes again,
  writes both files exclusively and renames the owned partial directory.
  A claimed failure retains the cleanup obligation, never reports it cleaned.
- Component-observer and real-J appearance qualification is retired, not an
  outstanding boundary checkpoint.
- Appearance-only H2/H3, operator-installation and joint-acceptance work is retired;
  this does not remove retained boundary or provider-object cleanup safety.

The parent transport in `test-window-policy.mjs` admits only the exact serialized
and parsed bootstrap GET, with fixed outgoing headers, no redirects or cookies,
a bounded response and atomic attempts. `openBootstrapPage` loads those bytes in
memory; child routes never grant an external send, including a second bootstrap
request. Contexts are private, offline, service-worker blocked and uncached by
routing. Deadline, cancellation and cap close the owned browser. The required
sender is supplied by the trusted caller; no default network client exists.
Hosted controls use only synthetic responses and make no provider request.
Native direct-client probes and browser negatives run only on hosted CI.
No appearance provider/scenario composition is planned; these synthetic boundary
controls neither enable nor qualify a provider window.
