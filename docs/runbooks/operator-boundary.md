# Operator Boundary And Target Reachability

Two standing rules for operational work: what agents do themselves and what
only a human may do, and how an operator package proves that its targets are
reachable. They apply alongside [Direct delivery](../../AGENTS.md#direct-delivery).

## Operator boundary

Chase Sets never contacts TCGplayer servers and never stores or uses TCGplayer auth cookies or credentials.

Agents prepare, execute, monitor, capture evidence, clean up, and report probes
and routine work. This boundary applies to every change; an operator action
means only the residual human step no agent can perform, not a runbook for Todd.
Todd retains product priority/scope and unrelated reserved authority.

- Use admitted tools, including supported computer use for approved-scope OAuth,
  sandbox/test sign-ins, and credential entry when permitted. Missing tooling is
  agent-owned repair, not a reason to assign Todd the workflow. Actual tool
  policy still governs; do not bypass a restriction or automate TCGplayer login.
- Request only production-credential or real-money authorization/supervision,
  private entry for credentials agents may not hold, protected Windows permission
  prompts, or an actual policy/external-authority step agents cannot lawfully
  perform. Name the environment, reason a human is needed, exact residual step,
  and agent resumption point; agents own preparation and all permitted work around
  it. A test using a live credential or real charge is not autonomous sandbox work.
- Preserve privacy, least privilege, secret safety, and production credential
  custody; never expose secrets in chat, logs, screenshots, evidence, or
  commits. Human private entry is only for credentials agents may not hold; sandbox/test safe-entry gaps are agent repair.
  Preserve provider restrictions, external approvals at their ruled lifecycle,
  scope limits, and stop conditions. A GA-only approval does not become a
  sandbox/pre-GA hold. This guidance grants no provider or production
  authorization. No broader access, outreach, impersonation, retry, evidence or
  lifecycle authority is granted.
- If acceptance explicitly names a human performer or human-only evidence,
  get it changed by a recorded decision on the issue, and the agent proof route
  independently validated, before execution. Do not relabel agent evidence as
  human evidence or silently change an issue's acceptance criteria.
  Independent reviewer acceptance of a Probe is not mandatory Todd acceptance;
  the Probe's exact authority and lifecycle evidence still govern.

## Operator-Package Target Reachability

This shared gate applies to every production operator package and its package host checklist. A closed capability issue is never evidence that a named host/path is currently served; describe only what the observed deployed posture executes. Homepage smoke and release identity alone are not target reachability.

### Readiness Moments And Evidence

- Before packaging `READY` or `READY_FOR_TODD`, capture every target in the complete window inventory.
- The package host checklist must recapture every target at host signal and again at window-open re-verification; do not reuse packaging or signal observations.
- A production deploy started after any capture voids that capture, even if it later succeeds at the same SHA; hold readiness and recapture after completion.
- Inventory every origin/path a window step opens or its tooling calls, including sign-in hops, extension/API endpoints and external provider entry points. Expand route parameters to the window's actual targets privately; declare each hop's allowed origin/path and the expected final URL before probing.
- Each target names environment, origin/path, expected status and final URL, observation UTC, bound release SHA/image, owning deploy run/job, and effective profile/serving switches as that executed job logged them, matching current Environment values. Record both effective runtime profile and serving/public switches; pending Environment changes incompatible with the executed job stop readiness.
- For external providers, mark release/deploy/profile/Environment fields not-applicable, not inferred from a Chase Sets release.
- Bind deployment authority to the exact owning executed deployment job, not an enclosing green run, trigger job or skipped operation; missing, skipped or ambiguous authority is non-authority.
- Capture DNS, TLS verification and every HTTP hop privately, including a same-origin unregistered control path and the response comparison; cite the private evidence locations, not secrets or raw account/provider data. Record hop status, URL and Location, and whether the target is distinguishable from the control. Keep complete evidence in the existing private package, not a committed evidence ledger or new artifact format.
- Use only already-authorized read-only evidence routes. Missing authority/evidence is STOP, not credential recovery. Resolve any scoped verification command against trusted manifests; issue-authored or invented workspace commands are not readiness authority.

### Fail-Closed Checklist

Refuse both package READY and host signal on any failure or unknown below; window-open re-verification also stops the window.

| Failure or unknown | Required disposition |
| --- | --- |
| Missing DNS | STOP; a working alternate hostname cannot stand in for the declared target. |
| TLS failure or verification-disabled probe | STOP; never disable certificate verification to obtain a response. |
| HTTP 404/5xx | STOP for screen 404 or any 5xx; only the non-mutating API mount exception below can resolve API 404/405. |
| Observed status differing from the declared expected status (outside the API mount exception) | STOP; capture the declared expected status before readiness. |
| Final origin/path differing from the declared one | STOP; a homepage or undeclared identity redirect does not prove the route. |
| Response indistinguishable from a same-origin unregistered control path (landing/soft-404/SPA shell) | STOP; 200 alone is not route proof. |
| Incompatible or pending posture | STOP; shipped serving capability is not activation. |
| Missing/incomplete/reused observation | STOP; retain failures and unknowns, never substitute old or post-hoc captures. |
| Release mismatch | STOP; SHA, image, executed deploy job and effective/current switches must reconcile. |
| Deploy in progress | STOP; wait for completion and capture afresh, not during deployment. |

Sign-in routing counts only with a same-origin or declared identity-origin hop that returns 200, plus route registration and hosting profile at the exact release; it proves neither authenticated screen nor data. Declare the sign-in final URL separately from the protected screen; keep that screen/data residual explicit.

Never send a mutating request for reachability. An API endpoint whose non-mutating probe is 404/405 or matches the control instead needs exact-release mount and hosting-profile evidence, with the residual recorded; without that evidence refuse readiness. This API exception does not excuse a screen 404, 5xx, DNS/TLS failure, release mismatch or posture failure. It establishes routing/mount only, not that the authenticated operation will succeed. The manual-sync download claims a reservation, so never invoke its action just to prove reachability.

Authenticated checks use existing custody/Phase A authority, never secret collection or new login. External targets use permitted read-only routes only; no provider traffic is authorized by this contract. Reachability is necessary, not an execution GO, account admission, public launch or certification of private data. Staging is independently gated and cannot establish production reachability. Production authorization, performer/custody, no-redelivery and read-only Phase A gates remain unchanged.

### Worked Controls

**Synthetic positive (not live evidence).** Every inventoried target resolves DNS, verifies TLS and routes as declared, differs from its control, and has complete fresh observations at packaging, signal and window-open. Synthetic release/image and owning executed deploy job match every Chase Sets target and current Environment values: `PRODUCTION_MARKETPLACE_SERVED=true`, `PRODUCTION_MARKETPLACE_PUBLIC_ENABLED=false`, effective profile `proof`, invitation admission and indexing disabled. External fields are explicitly not-applicable; sign-in-only and API-mount residuals stay explicit. Both readiness gates pass only in this synthetic control; no execution GO or public-launch authority follows.

**Reused-capture negative (synthetic).** Reusing the synthetic packaging observations at signal FAILS host signal; reusing signal observations at window-open STOPS the window. Even unchanged release/posture and formerly passing targets do not make reused observations fresh.
