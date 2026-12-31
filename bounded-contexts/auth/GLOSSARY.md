# Auth Glossary

## Authentication

The process of proving who a user is so Chase Sets can create or continue a session.

## Authorization

The process of deciding what an authenticated actor is allowed to do after authentication succeeds.

Authorization is downstream of Auth. Auth may help resolve the actor, but it does not own business permissions.

## Session

The authenticated browser or API interaction window that lets a user continue acting without signing in again on every request.

Auth owns the interactive session lifecycle, the session aggregate, and the session token that resumes it.

## Session Token

The secret value that identifies the active session when sent back to Chase Sets.

Session-token persistence belongs to Auth.

## Session Authority Grant

Auth's class-C grant for `session/<sessionId>`, captured from complete canonical Session history and the matching SQL Session Token, never a projection. It binds the real User, Session stream revision (the Owner-Stream Seal version), SQL token revision and earliest UTC expiry. Session and token writers record CLOSING before mutation and install only after all registered consumers acknowledge CLOSED-THROUGH. No consumers means immediate installation. A pending closure refuses capture and writers report a retryable conflict rather than an applied result. Retrying the retained writer resumes durable closure. A write that ends the Session is the exception: it commits together with CLOSING, waits for no consumer, and the closure follows it. The `auth.session-closure-recovery` job finishes, every minute, the closures a consumer could not acknowledge, and fails with `session_closure_recovery_pending` while one stays open. Expiry is checked by the consumer's store clock under its terminal guard lock, not a timer, lease or closure transition. Pre-enrollment Sessions start OPEN at creation epoch zero.

## User Session Authority

Auth's per-User event stream (`auth.user-session-authority-<userId>`) whose complete, monotonic history folds to that User's current Session Generation. A User with no history is at generation 0. Every Session start guards its append on this stream's version, so a start cannot commit across a concurrent advance, and actor resolution reads it on every request. Foreign, unknown, malformed, non-monotonic, or capped history fails closed. Only the successor bulk sign-out slice may advance it; nothing in Auth does yet.

## Session Generation

The User Session Authority generation a Session was started in, recorded on `auth.session.started` (a start recorded before the floor carries none and reads as 0). A Session authenticates only while its generation equals its User's current generation: an older one is superseded and a newer or malformed one is ambiguous, and both resolve to no actor on projection-hit and projection-miss paths alike. `identity_sessions.session_generation` is display-only and never grants. Only a real Auth Session (`sessionProvenance: "auth-session"`) has a current Session; guest-checkout (`guest:`) and linked-platform (`ucp:`) handles never name a Session stream.

## Account Selection

The continuation step used when one authenticated user can act for more than one account and must choose which account to use for the current session.

## First Proof

The moment a person proves an email or phone of their User and had proven none before. A confirmation by an operator is not a proof by the person. Unless the browser is already signed in as that User, it ends the ways to sign in, Sessions and agents set up earlier and sets the password aside until the person confirms or replaces it. Auth records it once per User in `auth_first_contact_proofs`. See [Flexible Sign-In](./docs/flexible-sign-in.md#the-first-proof-of-an-email-or-phone).

## Pending Registration

A registration staged on its magic-link row (`identity_magic_link_tokens.pending_registration`) until the emailed link is consumed: names, the signed registration consent submission, an optional password hash and verified passkey material, and the User, credential and Session ids reserved for it. It never holds a plaintext password. Consuming the link finishes the registration under those reserved ids and is retry-safe: the link's row lock is held on a separate capped direct Auth pool, Identity's registration claim decides which writes are still missing, the reserved Session starts once, and the Session Token write commits together with the link's consumption, which also clears the payload. A different User that already owns the email is signed in normally instead and receives none of the staged details. Expiry retention deletes an unconsumed payload with its row.

## Actor

The authenticated execution identity used by hosts and APIs after session resolution. An actor includes the selected account context and permission set.

Auth resolves the actor for hosts. Identity remains upstream for the user, account, membership, and permission facts included in that actor.

## Staging Receipt Lookup Service Actor

The **Staging Receipt Lookup Service Actor** is the staging-only Auth actor resolved
from the dedicated eBay receipt lookup bearer. It carries the
`channels.receipt.lookup` permission and refuses human session or cookie context.

## Projected Capability Grants

Auth's per-request copy of Identity's current Capability Grants, carried on a Session-backed actor as `capabilityAssignments` (key, assignment id, assignment version). Auth projects `identity.account-capability.granted` and `.revoked` into `auth_identity_account_capabilities`, keeping the newest assignment version per tenant, Account and key, and reads the selected Account's grants on every actor resolution. A grant or revoke therefore applies on the next request after projection commit, an already-resolved actor keeps its snapshot, and switching Accounts never carries another Account's grant. Actors without an active Membership resolve to no actor, an actor whose email is unverified for commerce carries no grant, and guest checkout and UCP/agent actors never carry one. Only `support.evidence.any-case` can be granted today.

## RevokeAgentGrantPaymentInstruments

Auth's optional host-supplied agent grant revocation effect. Payments owns instrument cleanup; hosts supply the operation without a production Auth-to-Payments dependency.

## Guest Contact

The normalized email address and trimmed display name bound once to a guest checkout Account before an email-dependent claim journey can begin.

Auth owns Guest Contact. It is absent when guest checkout starts without contact details, becomes immutable when bound, and is converted into User identity at claim.

## Guest Checkout Token

The opaque Auth credential that authorizes an Account-backed guest checkout before the guest has claimed that Account as a User.

A Guest Checkout Token may exist without Guest Contact. Auth revokes it when checkout exits or the guest Account is successfully claimed.

## guest-buyer

The Auth actor role resolved from a valid Guest Checkout Token. A `guest-buyer` acts for the guest Account with only the permissions needed to continue guest checkout; it is not a User or Membership fact.

## Return Path

The safe in-app path that Auth sends the user back to after sign-in, registration, or account selection completes.

## Invitation Acceptance

The Auth-owned recipient journey that inspects an Identity-owned Invitation, proves control of its emailed acceptance token, creates a password or passkey when needed, and starts a session in the invited account with the invited role.

Identity remains the source of truth for Invitation status, expiry, token consumption, and the resulting Membership. Auth owns the tokenized email intent, recipient page, credential ceremony, and authenticated landing.

## Invitation Acceptance Attempt

One nonsecret, actor- and Invitation-bound Auth journey. Its UUID, versioned binding and bounded checkpoints correlate owner reads and reserved identities, not permission to replay a credential, Session Token or cookie. Complete Identity history proves acceptance; status lookup never issues Session authority. Recorded attempts remain readable after deactivation. Terminal retention removes only lookup markers after 30 days, not authoritative event history or nonterminal recovery state.

## Sign-In Identifier

A **Sign-In Identifier** is the contact value Auth accepts to start an authentication journey.

Examples:

- Email address
- Phone number

Notes:

- Identity owns the durable Contact Method facts for a user.
- Auth owns how a sign-in identifier is normalized, challenged, consumed, and converted into a session.
- A normalized sign-in identifier must resolve to one user before it can continue an existing-user journey.

## Phone Code

A **Phone Code** is a short-lived Auth challenge sent to a phone number and consumed to start or continue a session.

Notes:

- Phone Code delivery uses the provider-neutral Notifications contract with the `sms` channel.
- Auth persists and consumes the challenge; it does not call Twilio or any other SMS provider directly.
- A phone-based registration creates Identity user, account, membership, verified phone Contact Method, and `sms-code` Authentication Method facts only after code verification succeeds.

## Checkout Registration Continuation

A **Checkout Registration Continuation** is the Auth-owned registration journey that returns a signed-in account to an in-progress checkout source intent.

Notes:

- Passkey is the default registration method for purchase-intent checkout, with magic link available as the passwordless fallback.
- Checkout owns the purchase-intent workflow state; Auth owns registration, authentication method selection, session creation, account selection, and safe return paths.

## Social Login

A **Social Login** is an Auth-owned sign-in or registration journey that uses an external identity provider account to authenticate a user.

Notes:

- Google and Facebook are the first supported Social Login Providers.
- Auth owns provider redirect state, callback verification, safe return paths, session creation, and account-selection continuation.
- Identity owns the durable user-level Social Login Link that records which provider identity can authenticate a user.
- Social Login may auto-link by email only when the provider proves email ownership. An unverified provider email can link only after the existing user authenticates another way.

## Social Login Provider

A **Social Login Provider** is an external identity provider configured for Social Login.

Examples:

- Google
- Facebook

Provider access tokens, client secrets, and raw provider payloads are integration details. They must stay out of Auth session events and Identity user events.

## OAuth Authorization

Connection-scoped Connector authorization uses Auth's separate `channel-connector`
scope family and does not create delegated agent access. Channels owns Connector
Pairing; Auth issues and revokes the bound grant and its rotating credentials.

An **OAuth Authorization** is the Auth-owned user journey that lets a user select an account and grant delegated UCP access to an external platform.

Notes:

- Auth owns authorization, account selection, token-facing actor resolution, and safe return paths.
- Identity owns the durable Linked Platform Authorization consent and revocation facts.

## OAuth Consent

**OAuth Consent** is the interactive approve or deny step of an OAuth Authorization. Every request requires a decision from the bound browser session for its active account and exact requested scopes. Auth stores only the hash of a ten-minute, single-use consent token. Approve issues the authorization code; deny consumes the request without issuing one. Agent-bearer and guest-checkout actors cannot give OAuth Consent.

## Dynamic Client Registration

**Dynamic Client Registration** is the Auth-owned OAuth endpoint that lets an agent platform register a public PKCE client for UCP access.

Notes:

- Auth accepts only public clients and does not issue, store, or echo client secrets.
- Registered redirect URLs, client/profile URLs, and scopes bound what the later OAuth Authorization request may use.

## Client ID Metadata Document

A **Client ID Metadata Document** is a trusted URL used as an OAuth `client_id` whose JSON metadata describes the public client.

Notes:

- Auth resolves the document during OAuth Authorization and applies the same public-client, redirect URL, and scope constraints used for Dynamic Client Registration.

## Operator Scope

An **Operator Scope** (`operations:read`, `operations:write`) lets an agent grant reach the platform-wide `operator` capabilities on native `/mcp`. `operations:write` implies `operations:read`.

Notes:

- Operator Scopes map to no permission, so they never widen an HTTP or commerce actor. An operator capability runs only when Identity's operator authority, reading the actor's Membership aggregate, finds an active `platform-admin` membership for the actor's user and account, and then runs with that authority's role permissions. On every other path an agent acts only for the account and person that linked it, whatever their role; `actsAsPlatformAdmin` in `@chase-sets/auth-context` answers which of the two applies.
- Registration accepts them from any client, but no OAuth metadata document, connector package or developer portal advertises them, and authorize refuses any request naming one until operator sign-in adds its own consent gate.

## Agent Activity Reason

An **Agent Activity Reason** is the closed value (`reason_code`) that says why a connected agent's call was refused, failed or not run again. It is read from the outcome and diagnostic text the MCP audit log stored, so older activity has one too; text that matches nothing reads as `other`.

Notes:

- The diagnostic text is an open set for operators. It stays in the audit log: the activity read sends only `reason_code`, and pages word that.
